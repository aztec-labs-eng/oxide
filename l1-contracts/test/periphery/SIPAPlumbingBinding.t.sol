// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {console2} from "forge-std/console2.sol";
import {Vm} from "forge-std/Vm.sol";

import {DepositSIPA, DEPOSIT_FEE} from "@periphery/DepositSIPA.sol";
import {Ownable} from "@oz/access/Ownable.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {DepositGateway} from "@periphery/DepositGateway.sol";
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

contract RogueGateway {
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

contract SIPAPlumbingBindingTest is RegistrationTestBase {
  address internal attacker = makeAddr("attacker");

  function test_GivenTheCloneArgs_ThenTheyNameNoContract() external {
    bytes memory intent = _depositIntent("shape");
    DepositSIPA sipa = _depositSIPA(intent);

    assertEq(abi.encode(SIPABase.Args(keccak256(intent), makeAddr("recovery"), ROLLUP_VERSION, true)).length, 4 * 32);
    assertEq(address(sipa.depositPool()), address(gateway));
    assertEq(sipa.depositFee(), DEPOSIT_FEE);
    assertEq(address(depositSIPAImplementation.DEPOSIT_POOL()), address(gateway));
    assertEq(depositSIPAImplementation.DEPOSIT_FEE(), DEPOSIT_FEE);
  }

  function test_GivenARogueGateway_ThenNoSIPACanSettleAgainstIt() external {
    RogueGateway rogue = new RogueGateway(address(nameRegistry), ROLLUP_VERSION, attacker);
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(registrationData, REGISTRATION_MIN + REGISTRATION_FEE);

    assertEq(address(sipa.depositPool()), address(gateway));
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

  function test_GivenARegistrationSweep_ThenOnlyTheImplementationsFeeIsCharged() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(registrationData, REGISTRATION_MIN + REGISTRATION_FEE);

    uint256 sweepFee = registrationSIPAImplementation.DEPOSIT_FEE();
    assertEq(sipa.depositFee(), sweepFee, "the clone charges its implementation's fee and no other");

    _sweepRegistrationAsAttacker(sipa, registrationData);

    assertEq(underlying.balanceOf(attacker), sweepFee, "only the relayer's cut is the relayer's");
    assertEq(underlying.balanceOf(address(portal)), REGISTRATION_MIN, "the deposit must reach the portal");
  }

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

    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, block.timestamp + 1 days);
    bytes memory proofs = _regProofs(consent, auth, _noTerms());
    vm.prank(attacker);
    vm.expectPartialRevert(Errors.RegistrationController__InvalidConsent.selector);
    front.sweep(address(underlying), attacker, registrationData, proofs);

    assertEq(nameRegistry.ownerOf(NAME_HASH), address(0));
    _sweepRegistrationAsAttacker(victim, registrationData);
    assertEq(nameRegistry.ownerOf(NAME_HASH), defaultOwner);
    assertEq(underlying.balanceOf(address(victim)), 0, "the victim's deposit is not stranded");
  }

  function test_GivenASelfFundedSweep_ThenItDrawsLessThanItCost() external {
    uint128 fee = uint128(DEPOSIT_FEE);
    MockV3Aggregator feed = new MockV3Aggregator(8, 3000e8);
    DepositSubsidyManager sm =
      new DepositSubsidyManager(OWNER, address(gateway), AggregatorV3Interface(address(feed)), sipaFactory);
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
    uint256 realCostUsd = (burnt - Math.min(refund, burnt / 5)) * 1 gwei * 3000;
    console2.log("warm", warm, "subsidy", subsidy);
    console2.log("gas burnt", burnt, "real cost (1e18 USD)", realCostUsd);

    assertEq(underlying.balanceOf(relayer) - relayerBefore, subsidy + fee, "the payout is the subsidy plus the fee");
    assertLt(subsidy, realCostUsd, "a self-swept deposit must never earn more than the gas it burnt");
    assertLt(subsidy, 1e18, "an ordinary deposit sweep is nowhere near the 12 DAI ceiling");
  }

  function test_GivenEachIntent_ThenTheQuoteIsKeyedOnIt() external {
    uint128 fee = uint128(DEPOSIT_FEE);
    MockV3Aggregator feed = new MockV3Aggregator(8, 3000e8);
    DepositSubsidyManager sm =
      new DepositSubsidyManager(OWNER, address(gateway), AggregatorV3Interface(address(feed)), sipaFactory);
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
    assertGt(sm.SWEEP_GAS_DEPOSIT_USDC_CEILING(), sm.SWEEP_GAS_DEPOSIT_CEILING(), "the USDC route carries swap gas");
    assertGt(sm.SWEEP_GAS_DEPOSIT_USDT_CEILING(), sm.SWEEP_GAS_DEPOSIT_CEILING(), "the USDT route carries swap gas");
  }

  function test_GivenAGrowingBlessedSet_ThenTheGateCostDoesNotGrow() external {
    bytes memory intent = _depositIntent("gate");
    DepositSIPA sipa = _depositSIPA(intent);
    underlying.mint(address(sipa), 100 ether);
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

    assertEq(costs[2], costs[1], "the gate must not get dearer as the set grows");
  }

  function test_GivenAVersionRoll_ThenTheOlderImplementationStaysBlessed() external {
    bytes memory intent = _depositIntent("roll");
    DepositSIPA sipa = _depositSIPA(intent);
    underlying.mint(address(sipa), 100 ether);

    DepositGateway nextGateway = new DepositGateway(IOxidePortal(address(portal)), address(nameRegistry));
    vm.mockCall(address(nextGateway), abi.encodeWithSignature("rollupVersion()"), abi.encode(ROLLUP_VERSION + 1));
    address nextDeposit = address(new DepositSIPA(IDepositPool(address(nextGateway)), DEPOSIT_FEE));
    address nextRegistration = address(new RegistrationSIPA(IDepositPool(address(nextGateway)), REGISTRATION_SWEEP_FEE));
    vm.startPrank(OWNER);
    sipaFactory.bless(nextDeposit);
    sipaFactory.bless(nextRegistration);
    vm.stopPrank();

    assertTrue(sipaFactory.isBlessed(address(sipa)), "the older implementation must stay blessed");
    vm.prank(relayer);
    sipa.sweep(address(underlying), relayer, intent, "");
    assertEq(underlying.balanceOf(address(sipa)), 0, "a SIPA funded before the roll must still sweep");
  }

  function test_GivenAGenerationRoll_ThenTheNewGatewayGetsItsOwnPointer() external {
    DepositGateway nextGateway = new DepositGateway(IOxidePortal(address(portal)), address(nameRegistry));
    assertEq(nextGateway.rollupVersion(), gateway.rollupVersion(), "a generation roll keeps the rollup version");

    address nextDeposit = address(new DepositSIPA(IDepositPool(address(nextGateway)), DEPOSIT_FEE));
    address nextRegistration = address(new RegistrationSIPA(IDepositPool(address(nextGateway)), REGISTRATION_SWEEP_FEE));
    vm.startPrank(OWNER);
    sipaFactory.bless(nextDeposit);
    sipaFactory.bless(nextRegistration);
    vm.stopPrank();

    assertEq(sipaFactory.implementationFor(address(nextGateway), SIPABase.Intent.Deposit), nextDeposit);
    assertEq(sipaFactory.implementationFor(address(nextGateway), SIPABase.Intent.Registration), nextRegistration);
    assertEq(
      sipaFactory.implementationFor(address(gateway), SIPABase.Intent.Deposit), address(depositSIPAImplementation)
    );
    assertEq(
      sipaFactory.implementationFor(address(gateway), SIPABase.Intent.Registration),
      address(registrationSIPAImplementation)
    );
    assertTrue(sipaFactory.intentOf(address(depositSIPAImplementation)) == SIPABase.Intent.Deposit);
  }

  function test_GivenAPointedGateway_WhenBlessingASecondImplementation_ThenReverts() external {
    address secondDeposit = address(new DepositSIPA(IDepositPool(address(gateway)), DEPOSIT_FEE + 1));

    vm.prank(OWNER);
    vm.expectRevert(
      abi.encodeWithSelector(
        Errors.SIPAFactory__PoolIntentAlreadyPointed.selector,
        address(gateway),
        uint8(SIPABase.Intent.Deposit),
        address(depositSIPAImplementation)
      )
    );
    sipaFactory.bless(secondDeposit);

    assertEq(
      sipaFactory.implementationFor(address(gateway), SIPABase.Intent.Deposit), address(depositSIPAImplementation)
    );
    assertTrue(sipaFactory.intentOf(secondDeposit) == SIPABase.Intent.None, "a refused bless admits nothing");
  }

  function test_GivenAGatewayPointedForOneFamily_ThenTheOtherFamilyStillBlesses() external {
    DepositGateway freshGateway = new DepositGateway(IOxidePortal(address(portal)), address(nameRegistry));
    address deposit = address(new DepositSIPA(IDepositPool(address(freshGateway)), DEPOSIT_FEE));
    address registration = address(new RegistrationSIPA(IDepositPool(address(freshGateway)), REGISTRATION_SWEEP_FEE));

    vm.startPrank(OWNER);
    sipaFactory.bless(deposit);
    sipaFactory.bless(registration);
    vm.stopPrank();

    assertEq(sipaFactory.implementationFor(address(freshGateway), SIPABase.Intent.Deposit), deposit);
    assertEq(sipaFactory.implementationFor(address(freshGateway), SIPABase.Intent.Registration), registration);
  }

  function test_GivenADepositImplementation_ThenItDoesNotAuthenticateARegistration() external {
    assertTrue(sipaFactory.intentOf(address(depositSIPAImplementation)) == SIPABase.Intent.Deposit);
    assertTrue(sipaFactory.intentOf(address(registrationSIPAImplementation)) == SIPABase.Intent.Registration);
    assertTrue(sipaFactory.intentOf(makeAddr("neither")) == SIPABase.Intent.None);
  }

  function test_GivenANonOwner_WhenBlessing_ThenReverts() external {
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
    sipaFactory.bless(address(depositSIPAImplementation));
  }

  function test_GivenANonImplementation_WhenBlessing_ThenReverts() external {
    vm.prank(OWNER);
    vm.expectRevert(Errors.SIPAFactory__ZeroImplementation.selector);
    sipaFactory.bless(address(0));
  }

  function test_GivenAZeroFeeImplementation_ThenItCannotBeBuilt() external {
    vm.expectRevert(Errors.SIPA__ZeroDepositFee.selector);
    new DepositSIPA(IDepositPool(address(gateway)), 0);
  }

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
