// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {console2} from "forge-std/console2.sol";
import {Vm} from "forge-std/Vm.sol";

import {DepositSIPA, DEPOSIT_FEE} from "@periphery/DepositSIPA.sol";
import {Ownable} from "@oz/access/Ownable.sol";
import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {Pool} from "@periphery/Pool.sol";
import {SIPAFactory} from "@periphery/SIPAFactory.sol";
import {RegistrationSIPA, REGISTRATION_SWEEP_FEE} from "@periphery/RegistrationSIPA.sol";
import {DepositSubsidyManager} from "@periphery/DepositSubsidyManager.sol";
import {SIPABase} from "@periphery/SIPABase.sol";
import {AccountMetadataRegistry} from "@periphery/AccountMetadataRegistry.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {IDepositPool} from "@periphery/interfaces/IDepositPool.sol";
import {ISIPA} from "@periphery/interfaces/ISIPA.sol";
import {DomainAuth} from "@periphery/interfaces/INameRegistry.sol";
import {Errors} from "@periphery/Errors.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {Math} from "@oz/utils/math/Math.sol";

import {RegistrationTestBase} from "@test/periphery/registration/RegistrationTestBase.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";

/// @dev A "deposit pool" an attacker would name if a SIPA could name one: it answers the version check and reports
///      the real name registry, so the registration reaches the real controller, and then keeps the deposit.
contract RoguePool {
  address public immutable NAME_REGISTRY;
  uint256 public immutable VERSION;
  address public immutable SINK;

  constructor(address _registry, uint256 _version, address _sink) {
    NAME_REGISTRY = _registry;
    VERSION = _version;
    SINK = _sink;
  }

  function rollupVersion() external view returns (uint256) {
    return VERSION;
  }

  function relayedDeposit(address token, address, uint256 amount, bytes32, uint256)
    external
    returns (bytes32, uint256, uint256)
  {
    IERC20(token).transferFrom(msg.sender, SINK, amount);
    return (bytes32(0), 0, amount);
  }
}

/**
 * @notice The deposit plumbing is not a SIPA's to choose. `SIPAFactory.deploySIPA` is permissionless and
 *         `SIPAFactory.isBlessed` proves provenance only — that an address is a factory clone of a blessed
 * implementation
 *         carrying the args baked into it. It says nothing about what those args hold, so any address a SIPA could
 *         name would be an address every consumer downstream has to remember to check, and one forgotten check is a
 *         stolen deposit.
 *
 *         The pool and the fee store are therefore read from the name registry, and these tests hold that line: the
 *         args a caller controls no longer reach either, so the attacks below have nowhere to attach.
 */
contract SIPAPlumbingBindingTest is RegistrationTestBase {
  address internal attacker = makeAddr("attacker");

  // ─── the args a caller chooses ───

  /// @dev The whole fix in one assertion. Four words, none of them an address a SIPA settles against.
  function test_GivenTheCloneArgs_ThenTheyNameNoContract() external {
    bytes memory intent = _depositIntent("shape");
    DepositSIPA sipa = _depositSIPA(intent);

    assertEq(abi.encode(SIPABase.Args(keccak256(intent), makeAddr("recovery"), ROLLUP_VERSION, true)).length, 4 * 32);
    // Both come from the registry, so two SIPAs deployed by different people share them by construction.
    assertEq(address(sipa.depositPool()), address(pool));
    assertEq(sipa.depositFee(), DEPOSIT_FEE);
    // The clone reads them off its implementation, so two SIPAs from different deployers share them by construction.
    assertEq(address(depositSIPAImplementation.DEPOSIT_POOL()), address(pool));
    assertEq(depositSIPAImplementation.DEPOSIT_FEE(), DEPOSIT_FEE);
  }

  // ─── the registration deposit floor ───

  /// @dev Pre-existing on main. The controller requires `balance >= REGISTRATION_MIN + fee`, which is only worth
  ///      something if the balance then reaches the real Pool. A SIPA naming a pool of the attacker's own settled
  ///      the registration in full — name claimed, record written, account deployed — and kept the deposit.
  function test_GivenARoguePool_ThenNoSIPACanSettleAgainstIt() external {
    RoguePool rogue = new RoguePool(address(nameRegistry), ROLLUP_VERSION, attacker);
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(registrationData, REGISTRATION_MIN + REGISTRATION_FEE);

    // The pool is the registry's, so the rogue never enters the settlement path however it is deployed or funded.
    assertEq(address(sipa.depositPool()), address(pool));
    assertNotEq(address(sipa.depositPool()), address(rogue));

    uint256 portalBefore = underlying.balanceOf(address(portal));
    _sweepRegistrationAsAttacker(sipa, registrationData);

    assertEq(underlying.balanceOf(attacker), REGISTRATION_SWEEP_FEE, "only the relayer's cut is the sweeper's");
    assertEq(
      underlying.balanceOf(address(portal)) - portalBefore,
      REGISTRATION_MIN,
      "the floor the controller enforced must reach the portal"
    );
  }

  /// @dev Pre-existing on main, and the sharper half: it needed no rogue contract in the settlement path at all. A
  ///      fee store returning `balance - 1` made `Pool.relayedDeposit` pay the whole deposit out as the relayer fee
  ///      to whoever the sweep named, bridging one wei, with `REGISTRATION_MIN` satisfied all the way through.
  ///
  ///      There is no store left to be hostile. `_route` hands the Pool the implementation's own immutable, and a
  ///      registration clone's is `REGISTRATION_SWEEP_FEE` whoever sweeps it.
  function test_GivenARegistrationSweep_ThenOnlyTheImplementationsFeeIsCharged() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(registrationData, REGISTRATION_MIN + REGISTRATION_FEE);

    uint256 sweepFee = registrationSIPAImplementation.DEPOSIT_FEE();
    assertEq(sipa.depositFee(), sweepFee, "the clone charges its implementation's fee and no other");

    _sweepRegistrationAsAttacker(sipa, registrationData);

    assertEq(underlying.balanceOf(attacker), sweepFee, "only the relayer's cut is the relayer's");
    assertEq(underlying.balanceOf(address(portal)), REGISTRATION_MIN, "the deposit must reach the portal");
  }

  /// @dev A registration's proofs are broadcast before the deposit lands, and `deploySIPA` is permissionless, so
  ///      anyone can clone a second SIPA over the same intent — a different recovery address lands it elsewhere
  ///      while the commitment is unchanged. It is admitted here, as any factory clone of a blessed implementation
  ///      is; it is the consent that names one settling address, so the clone the payer never funded cannot spend
  ///      the broadcast proofs. Settling from it would burn the operator's NameClaim and strand the victim's
  ///      deposit behind `NameAlreadyRegistered` for good.
  function test_GivenAFrontRun_ThenTheParallelSIPACannotSettle() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase victim = _deployAndFund(registrationData, 100 ether);

    uint256 stake = REGISTRATION_MIN + REGISTRATION_FEE;
    underlying.mint(attacker, stake);
    SIPABase front = SIPABase(
      sipaFactory.deploySIPA(
        address(registrationSIPAImplementation),
        keccak256(registrationData),
        makeAddr("attackerRecovery"),
        ROLLUP_VERSION,
        true
      )
    );
    assertNotEq(address(front), address(victim));
    assertTrue(sipaFactory.isBlessed(address(front)), "provenance alone still admits it");
    vm.prank(attacker);
    underlying.transfer(address(front), stake);

    // The consent the broadcast carries names the victim's SIPA; nothing authorizes this one.
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, block.timestamp + 1 days);
    bytes memory proofs = _regProofs(consent, auth, _noTerms());
    vm.prank(attacker);
    vm.expectPartialRevert(Errors.RegistrationController__InvalidConsent.selector);
    front.sweep(address(underlying), attacker, registrationData, proofs);

    // The name is unclaimed and the operator's NameClaim unspent, so the victim's own SIPA still settles.
    assertEq(nameRegistry.ownerOf(NAME_HASH), address(0));
    _sweepRegistrationAsAttacker(victim, registrationData);
    assertEq(nameRegistry.ownerOf(NAME_HASH), defaultOwner);
    assertEq(underlying.balanceOf(address(victim)), 0, "the victim's deposit is not stranded");
  }

  // ─── the subsidy budget ───

  /// @dev The drain the measurement opened. The Pool read the fee store from inside the manager's `gasleft()`
  ///      window with 63/64 of the gas on hand, so a SIPA that could name its own store could report the fee floor
  ///      to the manager, charge nothing to the Pool, and burn the window out to the block gas limit.
  ///
  ///      Every leg of that is gone. There is no window to pad, no store to name, and the fee the manager quotes
  ///      against is the same immutable the Pool is handed — so a self-funded sweep draws less than it cost.
  function test_GivenASelfFundedSweep_ThenItDrawsLessThanItCost() external {
    uint128 fee = uint128(DEPOSIT_FEE);
    MockV3Aggregator feed = new MockV3Aggregator(8, 3000e8);
    DepositSubsidyManager sm =
      new DepositSubsidyManager(OWNER, address(portal), AggregatorV3Interface(address(feed)), sipaFactory);
    underlying.mint(address(sm), 100_000 ether);
    vm.prank(OWNER);
    sm.setDepositConfig(0.1e18, 12e18, fee);
    vm.fee(1 gwei);
    vm.txGasPrice(1 gwei);

    bytes memory intent = _depositIntent("drain");
    DepositSIPA sipa = _depositSIPA(intent);
    assertEq(sipa.depositFee(), DEPOSIT_FEE, "a SIPA has no fee of its own to name, only its implementation's");

    underlying.mint(address(sipa), 100 ether);
    vm.prank(relayer);
    uint256 warm = sm.sweepForSubsidy(ISIPA(address(sipa)), address(underlying), relayer, intent, "");
    underlying.mint(address(sipa), 100 ether);

    uint256 relayerBefore = underlying.balanceOf(relayer);
    vm.prank(relayer);
    uint256 subsidy = sm.sweepForSubsidy(ISIPA(address(sipa)), address(underlying), relayer, intent, "");
    Vm.Gas memory g = vm.lastCallGas();

    uint256 burnt = uint256(g.gasTotalUsed);
    uint256 refund = uint256(int256(g.gasRefunded));
    // 18-decimal USD: gas at one gwei is wei, and one wei is 3,000e-18 USD at the feed's price. The refund is
    // over-credited here because the fixture funds the SIPA in the same transaction, which understates the cost —
    // the strict direction for what this asserts.
    uint256 realCostUsd = (burnt - Math.min(refund, burnt / 5)) * 1 gwei * 3000;
    console2.log("warm", warm, "subsidy", subsidy);
    console2.log("gas burnt", burnt, "real cost (1e18 USD)", realCostUsd);

    assertEq(underlying.balanceOf(relayer) - relayerBefore, subsidy + fee, "the payout is the subsidy plus the fee");
    assertLt(subsidy, realCostUsd, "a self-swept deposit must never earn more than the gas it burnt");
    assertLt(subsidy, 1e18, "an ordinary deposit sweep is nowhere near the 12 DAI ceiling");
  }

  /// @dev And the pricing itself: the ceiling the quote is capped at is keyed on the intent the factory records for
  ///      the implementation, so a registration has its own headroom rather than sharing the deposit one.
  function test_GivenEachIntent_ThenTheQuoteIsKeyedOnIt() external {
    uint128 fee = uint128(DEPOSIT_FEE);
    MockV3Aggregator feed = new MockV3Aggregator(8, 3000e8);
    DepositSubsidyManager sm =
      new DepositSubsidyManager(OWNER, address(portal), AggregatorV3Interface(address(feed)), sipaFactory);
    underlying.mint(address(sm), 100_000 ether);
    vm.prank(OWNER);
    sm.setDepositConfig(0.1e18, type(uint128).max, fee);
    vm.fee(1 gwei);
    vm.txGasPrice(1 gwei);

    assertGt(
      sm.quoteSubsidy(fee, sm.SWEEP_GAS_REGISTRATION_CEILING()),
      sm.quoteSubsidy(fee, sm.SWEEP_GAS_DEPOSIT_CEILING()),
      "a registration must be quoted above a deposit at the ceiling"
    );
    // The stables carry the 3pool hop on top of the plain deposit route.
    assertGt(sm.SWEEP_GAS_DEPOSIT_USDC_CEILING(), sm.SWEEP_GAS_DEPOSIT_CEILING(), "the USDC route carries swap gas");
    assertGt(sm.SWEEP_GAS_DEPOSIT_USDT_CEILING(), sm.SWEEP_GAS_DEPOSIT_CEILING(), "the USDT route carries swap gas");
  }

  // ─── the blessed set ───

  /// @dev `DepositSubsidyManager.sweepForSubsidy` runs this gate on every sweep, so its cost is one every sweep
  ///      pays. It reads the implementation out of the clone's own code and looks it up in one slot, so it is flat in
  ///      the size of the set rather than a scan over it.
  function test_GivenAGrowingBlessedSet_ThenTheGateCostDoesNotGrow() external {
    bytes memory intent = _depositIntent("gate");
    DepositSIPA sipa = _depositSIPA(intent);
    underlying.mint(address(sipa), 100 ether);
    // Warm the slots so the figures compare like for like.
    vm.prank(relayer);
    sipa.sweep(address(underlying), relayer, intent, "");

    uint256[3] memory costs;
    uint256[3] memory sizes = [uint256(1), 4, 8];
    for (uint256 i = 0; i < sizes.length; i++) {
      _growBlessedSetTo(sizes[i]);
      uint256 before = gasleft();
      sipaFactory.isBlessed(address(sipa));
      costs[i] = before - gasleft();
      console2.log("blessed implementations", sizes[i], "isSIPA gas", costs[i]);
    }

    // The first reading pays a cold `intentOf` slot; every reading after it is warm. What matters is that four
    // implementations and eight cost the same, which a scan over the set would not.
    assertEq(costs[2], costs[1], "the gate must not get dearer as the set grows");
  }

  /// @dev The set only ever grows, which is what keeps a SIPA funded before a rollup version rolls sweepable after
  ///      it. A gate that could take a blessing away is a way to strand funded SIPAs.
  function test_GivenAVersionRoll_ThenTheOlderImplementationStaysBlessed() external {
    bytes memory intent = _depositIntent("roll");
    DepositSIPA sipa = _depositSIPA(intent);
    underlying.mint(address(sipa), 100 ether);

    // The next version's pool, and the implementations that carry it.
    Pool nextPool = new Pool(IRollup(address(rollup)), OWNER, address(nameRegistry));
    vm.mockCall(address(nextPool), abi.encodeWithSignature("rollupVersion()"), abi.encode(ROLLUP_VERSION + 1));
    address nextDeposit = address(new DepositSIPA(IDepositPool(address(nextPool)), DEPOSIT_FEE));
    address nextRegistration = address(new RegistrationSIPA(IDepositPool(address(nextPool)), REGISTRATION_SWEEP_FEE));
    vm.startPrank(OWNER);
    sipaFactory.bless(nextDeposit);
    sipaFactory.bless(nextRegistration);
    vm.stopPrank();

    assertTrue(sipaFactory.isBlessed(address(sipa)), "the older implementation must stay blessed");
    vm.prank(relayer);
    sipa.sweep(address(underlying), relayer, intent, "");
    assertEq(underlying.balanceOf(address(sipa)), 0, "a SIPA funded before the roll must still sweep");
  }

  /// @dev A generation roll deploys a new pool against the *same* rollup version, so keying the pointer on the pool
  ///      is what lets the second generation be blessed at all. A write-once version key could never have served it.
  function test_GivenAGenerationRoll_ThenTheNewPoolGetsItsOwnPointer() external {
    Pool nextPool = new Pool(IRollup(address(rollup)), OWNER, address(nameRegistry));
    assertEq(nextPool.rollupVersion(), pool.rollupVersion(), "a generation roll keeps the rollup version");

    address nextDeposit = address(new DepositSIPA(IDepositPool(address(nextPool)), DEPOSIT_FEE));
    address nextRegistration = address(new RegistrationSIPA(IDepositPool(address(nextPool)), REGISTRATION_SWEEP_FEE));
    vm.startPrank(OWNER);
    sipaFactory.bless(nextDeposit);
    sipaFactory.bless(nextRegistration);
    vm.stopPrank();

    assertEq(sipaFactory.implementationFor(address(nextPool), SIPABase.Intent.Deposit), nextDeposit);
    assertEq(sipaFactory.implementationFor(address(nextPool), SIPABase.Intent.Registration), nextRegistration);
    // The first generation keeps both its pointer and its blessing.
    assertEq(sipaFactory.implementationFor(address(pool), SIPABase.Intent.Deposit), address(depositSIPAImplementation));
    assertEq(
      sipaFactory.implementationFor(address(pool), SIPABase.Intent.Registration),
      address(registrationSIPAImplementation)
    );
    assertTrue(sipaFactory.intentOf(address(depositSIPAImplementation)) == SIPABase.Intent.Deposit);
  }

  /// @dev Write-once. The owner cannot re-aim a live `(pool, intent)` pair at an implementation of its own
  ///      choosing, and a reader that memoized the pointer cannot drift from one that reads it live. The price is
  ///      that a fee change needs a new pool — a generation roll — because the fee is an implementation immutable
  ///      and a second implementation over the same pair can never become its pointer.
  function test_GivenAPointedPool_WhenBlessingASecondImplementation_ThenReverts() external {
    address secondDeposit = address(new DepositSIPA(IDepositPool(address(pool)), DEPOSIT_FEE + 1));

    vm.prank(OWNER);
    vm.expectRevert(
      abi.encodeWithSelector(
        Errors.SIPAFactory__PoolIntentAlreadyPointed.selector,
        address(pool),
        uint8(SIPABase.Intent.Deposit),
        address(depositSIPAImplementation)
      )
    );
    sipaFactory.bless(secondDeposit);

    assertEq(sipaFactory.implementationFor(address(pool), SIPABase.Intent.Deposit), address(depositSIPAImplementation));
    assertTrue(sipaFactory.intentOf(secondDeposit) == SIPABase.Intent.None, "a refused bless admits nothing");
  }

  /// @dev The pointer is keyed by `(pool, intent)`, so a pool already pointed for the deposit intent still admits
  ///      its registration sibling.
  function test_GivenAPoolPointedForOneFamily_ThenTheOtherFamilyStillBlesses() external {
    Pool freshPool = new Pool(IRollup(address(rollup)), OWNER, address(nameRegistry));
    address deposit = address(new DepositSIPA(IDepositPool(address(freshPool)), DEPOSIT_FEE));
    address registration = address(new RegistrationSIPA(IDepositPool(address(freshPool)), REGISTRATION_SWEEP_FEE));

    vm.startPrank(OWNER);
    sipaFactory.bless(deposit);
    sipaFactory.bless(registration);
    vm.stopPrank();

    assertEq(sipaFactory.implementationFor(address(freshPool), SIPABase.Intent.Deposit), deposit);
    assertEq(sipaFactory.implementationFor(address(freshPool), SIPABase.Intent.Registration), registration);
  }

  /// @dev The set is keyed by intent family, so a deposit implementation never authenticates a registration.
  function test_GivenADepositImplementation_ThenItDoesNotAuthenticateARegistration() external {
    assertTrue(sipaFactory.intentOf(address(depositSIPAImplementation)) == SIPABase.Intent.Deposit);
    assertTrue(sipaFactory.intentOf(address(registrationSIPAImplementation)) == SIPABase.Intent.Registration);
    assertTrue(sipaFactory.intentOf(makeAddr("neither")) == SIPABase.Intent.None);
  }

  /// @dev The blessed set is the one privileged surface here: a rogue implementation admitted to it would run its
  ///      own code inside the subsidy's measurement window and settle wherever it likes. Only the owner may add.
  function test_GivenANonOwner_WhenBlessing_ThenReverts() external {
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
    sipaFactory.bless(address(depositSIPAImplementation));
  }

  /// @dev Owner-input validation: an implementation that declares no intent family is operator error the factory
  ///      catches rather than a trust boundary.
  function test_GivenANonImplementation_WhenBlessing_ThenReverts() external {
    vm.prank(OWNER);
    vm.expectRevert(Errors.SIPAFactory__ZeroImplementation.selector);
    sipaFactory.bless(address(0));
  }

  /// @dev An implementation whose fee is zero would sweep for free and quote a subsidy against nothing, so the
  ///      constructor refuses it and no such implementation can reach `bless` at all.
  function test_GivenAZeroFeeImplementation_ThenItCannotBeBuilt() external {
    vm.expectRevert(Errors.SIPA__ZeroDepositFee.selector);
    new DepositSIPA(IDepositPool(address(pool)), 0);
  }

  /// @dev The offset the gate reads the implementation from is an OpenZeppelin `Clones` layout constant, and a
  ///      layout change would return a wrong address rather than revert. Pin it against a clone this factory made.
  function test_GivenAFactoryClone_ThenItsImplementationIsReadBackExactly() external {
    address clone = sipaFactory.deploySIPA(
      address(depositSIPAImplementation), keccak256("offset"), makeAddr("r"), ROLLUP_VERSION, true
    );
    assertEq(
      sipaFactory.cloneImplementation(clone),
      address(depositSIPAImplementation),
      "the ERC-1167 implementation offset has moved; the gate would read the wrong address"
    );
  }

  // ─── helpers ───

  /// @dev Blesses distinct implementation pairs under throwaway versions until the set holds `target` deposit
  ///      implementations. Each pair carries a pool of its own so the version cross-check passes.
  function _growBlessedSetTo(uint256 target) internal {
    while (blessedCount < target) {
      address poolFor = makeAddr(string.concat("setPool", vm.toString(blessedCount)));
      uint256 version = ROLLUP_VERSION + 100 + blessedCount;
      vm.mockCall(poolFor, abi.encodeWithSignature("rollupVersion()"), abi.encode(version));
      address deposit = address(new DepositSIPA(IDepositPool(poolFor), DEPOSIT_FEE));
      address registration = address(new RegistrationSIPA(IDepositPool(poolFor), REGISTRATION_SWEEP_FEE));
      vm.startPrank(OWNER);
      sipaFactory.bless(deposit);
      sipaFactory.bless(registration);
      vm.stopPrank();
      blessedCount++;
    }
  }

  uint256 internal blessedCount = 1;

  function _depositIntent(bytes32 _salt) internal pure returns (bytes memory) {
    return abi.encode(_salt);
  }

  function _depositSIPA(bytes memory _intent) internal returns (DepositSIPA) {
    return DepositSIPA(
      sipaFactory.deploySIPA(
        address(depositSIPAImplementation), keccak256(_intent), makeAddr("recovery"), ROLLUP_VERSION, true
      )
    );
  }

  function _sweepRegistrationAsAttacker(SIPABase _sipa, bytes memory _registrationData) internal {
    bytes memory consent = _consentSig(bootstrapKey, _registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, block.timestamp + 1 days);
    vm.prank(attacker);
    _sipa.sweep(address(underlying), attacker, _registrationData, _regProofs(consent, auth, _noTerms()));
  }
}
