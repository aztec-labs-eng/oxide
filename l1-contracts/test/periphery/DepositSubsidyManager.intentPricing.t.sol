// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {console2} from "forge-std/console2.sol";

import {DepositSIPA} from "@periphery/DepositSIPA.sol";
import {RegistrationSIPA} from "@periphery/RegistrationSIPA.sol";
import {IDepositPool} from "@periphery/interfaces/IDepositPool.sol";
import {DepositSubsidyManager} from "@periphery/DepositSubsidyManager.sol";
import {SIPAFactory} from "@periphery/SIPAFactory.sol";
import {SIPABase} from "@periphery/SIPABase.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {DomainAuth} from "@periphery/interfaces/INameRegistry.sol";
import {ISIPA} from "@periphery/interfaces/ISIPA.sol";

import {Errors} from "@periphery/Errors.sol";
import {ReentrancyGuardTransient} from "@oz/utils/ReentrancyGuardTransient.sol";

import {RegistrationTestBase} from "@test/periphery/registration/RegistrationTestBase.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";

/// @dev A "SIPA" whose sweep calls straight back into the entrypoint that is sweeping it.
contract ReentrantSIPA {
  DepositSubsidyManager internal immutable MANAGER;
  address internal immutable POOL;
  address internal immutable FEE_STORE;

  constructor(DepositSubsidyManager _manager, address _pool, address _feeStore) {
    MANAGER = _manager;
    POOL = _pool;
    FEE_STORE = _feeStore;
  }

  function depositPool() external view returns (address) {
    return POOL;
  }

  function depositFeeStore() external view returns (address) {
    return FEE_STORE;
  }

  function sweep(address token, address relayer, bytes calldata intentData, bytes calldata proofs) external {
    MANAGER.sweepForSubsidy(ISIPA(address(this)), token, relayer, intentData, proofs);
  }
}

/// @notice Coverage for how `DepositSubsidyManager.sweepForSubsidy` admits a sweep and prices it.
///
///         The quote is keyed on the intent family the factory records for the SIPA's implementation, so the same
///         entrypoint pays a registration on one constant and a deposit on another.
///
/// @dev    The manager is priced so its quote reads out as a plain gas count: the ETH/USD feed answers $1, the
///         basefee is two wei against a one-wei floor, and the profit target equals the deposit fee so the two
///         cancel. What a test reads back is therefore the intent's modeled gas.
contract DepositSubsidyManagerIntentPricingTest is RegistrationTestBase {
  uint256 internal constant DEPOSIT = 100 ether;

  DepositSubsidyManager internal sm;

  function setUp() public virtual override {
    super.setUp();
    // $1 per ETH on an 8-decimal feed and an 18-decimal token: the quote reads out as gas.
    MockV3Aggregator feed = new MockV3Aggregator(8, 1e8);
    sm = new DepositSubsidyManager(OWNER, address(portal), AggregatorV3Interface(address(feed)), sipaFactory);
    underlying.mint(address(sm), 1_000_000 ether);

    uint128 fee = uint128(feeStore.depositFee(underlying));
    vm.prank(OWNER);
    // One wei of floor under a two-wei basefee: the priced rate is one, so a quote reads out as a plain gas count.
    sm.setDepositConfig(fee, type(uint128).max, fee, 1);
    vm.fee(2);
    // The quote is capped by `tx.gasprice`, so the harness has to charge one.
    vm.txGasPrice(2);
  }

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

  function _sweep(address _sipa, bytes memory _intentData, bytes memory _proofs) internal returns (uint256) {
    return sm.sweepForSubsidy(ISIPA(_sipa), address(underlying), relayer, _intentData, _proofs);
  }

  // ─── gates ───

  function test_GivenANonSIPATarget_ThenTheSweepIsRefused() external {
    vm.expectRevert(abi.encodeWithSelector(Errors.DepositSubsidyManager__NotASIPA.selector, address(this)));
    sm.sweepForSubsidy(ISIPA(address(this)), address(underlying), relayer, _depositIntent("plain"), "");
  }

  function test_GivenASIPABoundToAnotherPool_ThenTheSweepIsRefused() external {
    // A blessed implementation carrying someone else's deposit pool would sweep into that pool and bill this
    // budget, so the manager checks the pool the SIPA settles into against its own.
    address foreign = makeAddr("otherPool");
    vm.mockCall(foreign, abi.encodeWithSignature("rollupVersion()"), abi.encode(ROLLUP_VERSION));
    vm.mockCall(foreign, abi.encodeWithSignature("DEPOSIT_FEE_STORE()"), abi.encode(address(feeStore)));
    DepositSIPA foreignImplementation = new DepositSIPA(IDepositPool(foreign), address(feeStore));
    RegistrationSIPA foreignRegistration = new RegistrationSIPA(IDepositPool(foreign), address(feeStore));
    vm.startPrank(OWNER);
    sipaFactory.bless(address(foreignImplementation));
    sipaFactory.bless(address(foreignRegistration));
    vm.stopPrank();

    DepositSIPA sipa = DepositSIPA(
      sipaFactory.deploySIPA(
        address(foreignImplementation), keccak256(_depositIntent("foreign")), makeAddr("recovery"), ROLLUP_VERSION, true
      )
    );
    underlying.mint(address(sipa), DEPOSIT);

    vm.expectRevert(
      abi.encodeWithSelector(Errors.DepositSubsidyManager__SIPABoundToAnotherPool.selector, address(sipa))
    );
    sm.sweepForSubsidy(ISIPA(address(sipa)), address(underlying), relayer, _depositIntent("foreign"), "");
  }

  function test_GivenANestedSweep_ThenItIsRefusedRatherThanPaidTwice() external {
    // A sweep inside a sweep would be paid on its own window and again as part of the enclosing one. Only a
    // blessed implementation can reach the entrypoint, so the check runs against a resolver that blesses anything.
    ReentrantSIPA attacker = new ReentrantSIPA(sm, address(pool), address(feeStore));
    // The stand-in is not a factory clone, so the factory's gate is mocked to admit it. The property under test is
    // the pricing, not the admission.
    vm.mockCall(
      address(sipaFactory),
      abi.encodeWithSelector(SIPAFactory.sipaIntentOf.selector),
      abi.encode(SIPABase.Intent.Deposit)
    );

    vm.expectRevert(ReentrancyGuardTransient.ReentrancyGuardReentrantCall.selector);
    sm.sweepForSubsidy(ISIPA(address(attacker)), address(underlying), relayer, _depositIntent("plain"), "");
  }

  function test_GivenAnUnfundedManager_ThenTheSweepStillLands() external {
    // The sandbox deploys the manager with nothing in it, so an empty reserve is an ordinary state rather than an
    // edge case. The sweep runs before the quote, the quote clamps to the balance on hand, and a zero payout is
    // skipped rather than transferred — some ERC-20s revert on a zero-value transfer.
    vm.prank(OWNER);
    sm.defund();
    assertEq(underlying.balanceOf(address(sm)), 0, "the manager must start empty");

    DepositSIPA sipa = _depositSIPA(_depositIntent("unfunded"));
    underlying.mint(address(sipa), DEPOSIT);
    uint256 portalBefore = underlying.balanceOf(address(portal));
    uint256 relayerBefore = underlying.balanceOf(relayer);
    uint256 fee = feeStore.depositFee(underlying);

    uint256 subsidy = _sweep(address(sipa), _depositIntent("unfunded"), "");

    assertEq(subsidy, 0, "an empty reserve quotes nothing");
    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT - fee, "the deposit still bridged");
    assertEq(underlying.balanceOf(relayer) - relayerBefore, fee, "the relayer got the fee and nothing more");
    assertEq(underlying.balanceOf(address(sipa)), 0, "the SIPA was swept");
  }

  // ─── intent-keyed pricing ───

  function test_GivenADepositSweep_ThenItIsQuotedOnTheDepositConstant() external {
    DepositSIPA sipa = _depositSIPA(_depositIntent("plain"));
    underlying.mint(address(sipa), DEPOSIT);

    assertEq(
      _sweep(address(sipa), _depositIntent("plain"), ""),
      sm.SWEEP_GAS_DEPOSIT(),
      "a deposit sweep must quote off the deposit constant"
    );
  }

  function test_GivenARegistrationSweep_ThenItIsQuotedOnTheRegistrationConstant() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, block.timestamp + 1 days);

    assertEq(
      _sweep(address(sipa), registrationData, _regProofs(consent, auth, _noTerms())),
      sm.SWEEP_GAS_REGISTRATION(),
      "a registration sweep must quote off the registration constant"
    );
  }

  /// @dev The reason the two constants exist. One figure serving both under-pays whichever intent it was not sized
  ///      for, and a registration does enough extra work that the gap makes it unprofitable to relay.
  function test_GivenBothIntents_ThenTheRegistrationIsQuotedWellAboveTheDeposit() external {
    DepositSIPA plain = _depositSIPA(_depositIntent("plain"));
    underlying.mint(address(plain), DEPOSIT);
    uint256 depositQuote = _sweep(address(plain), _depositIntent("plain"), "");

    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, block.timestamp + 1 days);
    uint256 registrationQuote = _sweep(address(sipa), registrationData, _regProofs(consent, auth, _noTerms()));

    console2.log("deposit quote", depositQuote, "registration quote", registrationQuote);
    assertGt(registrationQuote, depositQuote * 2, "the registration's extra work must be priced");
  }

  /// @dev A burnt-gas sweep quotes exactly what its intent quotes and not a unit more: with no measurement there is
  ///      nothing for a caller to inflate.
  function test_GivenASweepThatBurnsExtraGas_ThenTheQuoteDoesNotMove() external {
    DepositSIPA lean = _depositSIPA(_depositIntent("lean"));
    underlying.mint(address(lean), DEPOSIT);
    uint256 leanQuote = _sweep(address(lean), _depositIntent("lean"), "");

    // A second sweep of the same shape, driven with a great deal more gas on hand, quotes identically.
    DepositSIPA same = _depositSIPA(_depositIntent("same"));
    underlying.mint(address(same), DEPOSIT);
    uint256 sameQuote = sm.sweepForSubsidy{
      gas: 3_000_000
    }(ISIPA(address(same)), address(underlying), relayer, _depositIntent("same"), "");

    assertEq(sameQuote, leanQuote, "the quote is the intent's constant, not what the call was given to burn");
  }
}
