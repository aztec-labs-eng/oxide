// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {console2} from "forge-std/console2.sol";
import {Vm} from "forge-std/Vm.sol";

import {DepositSIPA} from "@periphery/DepositSIPA.sol";
import {DepositSubsidyManager} from "@periphery/DepositSubsidyManager.sol";
import {SIPABase} from "@periphery/SIPABase.sol";
import {AccountMetadataRegistry} from "@periphery/AccountMetadataRegistry.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {IDepositFeeStore} from "@periphery/interfaces/IDepositFeeStore.sol";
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

  function relayedDeposit(address token, address, uint256 amount, bytes32)
    external
    returns (bytes32, uint256, uint256)
  {
    IERC20(token).transferFrom(msg.sender, SINK, amount);
    return (bytes32(0), 0, amount);
  }
}

/// @dev A fee store an attacker would name if a SIPA could name one. Two-faced on purpose: it reports one figure to
///      a manager reading it before the sweep and another to the Pool reading it inside, and burns gas on the way.
contract HostileFeeStore is IDepositFeeStore {
  address public immutable POOL;
  uint256 public immutable BURN;
  uint256 public immutable REPORTED;
  uint256 public immutable CHARGED;

  constructor(address _pool, uint256 _burn, uint256 _reported, uint256 _charged) {
    POOL = _pool;
    BURN = _burn;
    REPORTED = _reported;
    CHARGED = _charged;
  }

  function depositFee(IERC20) external view override returns (uint256) {
    if (msg.sender != POOL) return REPORTED;
    if (BURN > 0) {
      uint256 stop = gasleft() - BURN;
      while (gasleft() > stop) {}
    }
    return CHARGED;
  }
}

/**
 * @notice The deposit plumbing is not a SIPA's to choose. `SIPAFactory.deploySIPA` is permissionless and
 *         `Resolver.isSIPA` proves provenance only — that an address is a factory clone of a blessed implementation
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
    assertEq(sipa.depositFeeStore(), address(feeStore));
    assertEq(address(sipa.NAME_REGISTRY()), address(nameRegistry));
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

    uint256 poolFee = feeStore.depositFee(underlying);
    assertEq(underlying.balanceOf(attacker), poolFee, "only the sender-funded fee is the sweeper's");
    assertEq(
      underlying.balanceOf(address(portal)) - portalBefore,
      REGISTRATION_MIN - poolFee,
      "the floor the controller enforced must reach the portal"
    );
  }

  /// @dev Pre-existing on main, and the sharper half: it needs no rogue contract in the settlement path at all. A
  ///      fee store returning `balance - 1` made `Pool.relayedDeposit` pay the whole deposit out as the relayer fee
  ///      to whoever the sweep named, bridging one wei, with `REGISTRATION_MIN` satisfied all the way through.
  function test_GivenAHostileFeeStore_ThenItCannotChargeARegistration() external {
    HostileFeeStore hostile =
      new HostileFeeStore(address(pool), 0, feeStore.depositFee(underlying), REGISTRATION_MIN - 1);
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(registrationData, REGISTRATION_MIN + REGISTRATION_FEE);

    assertEq(sipa.depositFeeStore(), address(feeStore));
    assertNotEq(sipa.depositFeeStore(), address(hostile));

    _sweepRegistrationAsAttacker(sipa, registrationData);

    uint256 poolFee = feeStore.depositFee(underlying);
    assertEq(underlying.balanceOf(attacker), poolFee, "only the sender-funded fee is the relayer's");
    assertEq(underlying.balanceOf(address(portal)), REGISTRATION_MIN - poolFee, "the deposit must reach the portal");
  }

  /// @dev Pre-existing on main. A registration's proofs are broadcast, so anyone can clone a SIPA over the same
  ///      intent and complete the registration first, stranding the victim's funded SIPA. With a rogue pool the
  ///      float came straight back and the grief cost the fee alone; now it costs the whole deposit, gifted to the
  ///      victim's own L2 recipient.
  function test_GivenAFrontRun_ThenItCostsTheAttackerTheWholeDeposit() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase victim = _deployAndFund(registrationData, 100 ether);

    uint256 stake = REGISTRATION_MIN + REGISTRATION_FEE;
    underlying.mint(attacker, stake);
    // A second clone over the same intent needs a different recovery address to land anywhere else.
    SIPABase front = SIPABase(
      sipaFactory.deploySIPA(
        sipaFactory.registrationSIPAImplementation(),
        keccak256(registrationData),
        makeAddr("attackerRecovery"),
        ROLLUP_VERSION,
        true
      )
    );
    vm.prank(attacker);
    underlying.transfer(address(front), stake);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    _sweepRegistrationAsAttacker(front, registrationData);

    assertEq(nameRegistry.ownerOf(NAME_HASH), defaultOwner, "the registration lands for the owner it names");
    // Everything but the sender-funded pool fee left the attacker for good, and it bridged to the victim's own
    // recipient commitment. The victim's funded SIPA is stranded, recoverable through its recovery key.
    assertEq(underlying.balanceOf(attacker), feeStore.depositFee(underlying), "the front-runner keeps only the fee");
    assertEq(underlying.balanceOf(address(portal)) - portalBefore, REGISTRATION_MIN - feeStore.depositFee(underlying));
    assertEq(underlying.balanceOf(address(victim)), 100 ether);
  }

  // ─── the subsidy budget ───

  /// @dev The drain this branch introduced. The Pool reads the fee store inside the manager's `gasleft()` window
  ///      with 63/64 of the gas on hand, so a SIPA that could name its own store could set `measured` to anything
  ///      up to the block gas limit and draw the ceiling on every sweep. Nothing a caller supplies runs in there
  ///      now, and the ceiling bounds what a measurement can quote even if something later does.
  function test_GivenAHostileFeeStore_ThenItCannotPadTheMeasurement() external {
    uint128 fee = uint128(feeStore.depositFee(underlying));
    MockV3Aggregator feed = new MockV3Aggregator(8, 3000e8);
    DepositSubsidyManager sm = new DepositSubsidyManager(OWNER, address(portal), AggregatorV3Interface(address(feed)));
    underlying.mint(address(sm), 100_000 ether);
    vm.prank(OWNER);
    sm.setDepositConfig(0.1e18, 12e18, fee, 0.01 gwei);
    vm.fee(1 gwei);
    vm.txGasPrice(1 gwei);

    // The store an attacker would name: reports the fee floor to the manager, charges nothing, burns 8M in-window.
    HostileFeeStore hostile = new HostileFeeStore(address(pool), 8_000_000, fee, 0);
    bytes memory intent = _depositIntent("drain");
    DepositSIPA sipa = _depositSIPA(intent);
    assertNotEq(sipa.depositFeeStore(), address(hostile), "a SIPA has no fee store of its own to name");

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
    // The ceiling of a padded sweep was `cfg.max`; an unpadded one draws a fraction of it and less than it cost.
    assertLt(subsidy, realCostUsd, "a self-swept deposit must never earn more than the gas it burnt");
    assertLt(subsidy, 1e18, "an ordinary deposit sweep is nowhere near the 12 DAI ceiling");
  }

  /// @dev And the ceiling itself, the defence in depth behind that: a measurement bigger than the dearest real
  ///      intent is priced at the ceiling, so anything that ever reintroduces in-window work a caller influences is
  ///      bounded rather than open to the block gas limit.
  function test_GivenAMeasurementPastTheCeiling_ThenTheQuoteStopsThere() external {
    uint128 fee = uint128(feeStore.depositFee(underlying));
    MockV3Aggregator feed = new MockV3Aggregator(8, 3000e8);
    DepositSubsidyManager sm = new DepositSubsidyManager(OWNER, address(portal), AggregatorV3Interface(address(feed)));
    underlying.mint(address(sm), 100_000 ether);
    vm.prank(OWNER);
    sm.setDepositConfig(0.1e18, type(uint128).max, fee, 0.01 gwei);
    vm.fee(1 gwei);
    vm.txGasPrice(1 gwei);

    uint256 ceiling = sm.MAX_PRICED_SWEEP_GAS();
    uint256 atCeiling = sm.quoteSubsidy(address(portal), fee, ceiling);
    assertEq(sm.quoteSubsidy(address(portal), fee, 30_000_000), atCeiling, "a block's worth of gas quotes no more");
    assertGt(atCeiling, sm.quoteSubsidy(address(portal), fee, ceiling - 1), "under the ceiling the quote still moves");
  }

  // ─── helpers ───

  function _depositIntent(bytes32 _salt) internal pure returns (bytes memory) {
    return abi.encode(_salt);
  }

  function _depositSIPA(bytes memory _intent) internal returns (DepositSIPA) {
    return DepositSIPA(
      sipaFactory.deploySIPA(
        sipaFactory.depositSIPAImplementation(), keccak256(_intent), makeAddr("recovery"), ROLLUP_VERSION, true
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
