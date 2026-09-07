// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {console2} from "forge-std/console2.sol";

import {DepositSIPA, DEPOSIT_FEE} from "@periphery/DepositSIPA.sol";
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

import {SweepGasFixture} from "@test/periphery/SweepGasFixture.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";

/// @dev A "SIPA" whose sweep calls straight back into the entrypoint that is sweeping it.
contract ReentrantSIPA {
  DepositSubsidyManager internal immutable MANAGER;
  address internal immutable POOL;
  uint256 internal immutable FEE;

  constructor(DepositSubsidyManager _manager, address _pool, uint256 _fee) {
    MANAGER = _manager;
    POOL = _pool;
    FEE = _fee;
  }

  function depositPool() external view returns (address) {
    return POOL;
  }

  function depositFee() external view returns (uint256) {
    return FEE;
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
/// @dev    The manager is priced so a quote inverts back to the gas it was taken at — see `SweepGasFixture` — so a
///         test can assert the constant the sweep was quoted on rather than a currency figure.
contract DepositSubsidyManagerIntentPricingTest is SweepGasFixture {
  uint256 internal constant DEPOSIT = 100 ether;

  DepositSubsidyManager internal sm;
  MockV3Aggregator internal feed;

  function setUp() public virtual override {
    super.setUp();
    feed = new MockV3Aggregator(8, PRICED_FEED_ANSWER);
    sm = new DepositSubsidyManager(OWNER, address(portal), AggregatorV3Interface(address(feed)), sipaFactory);
    underlying.mint(address(sm), 1_000_000 ether);

    vm.prank(OWNER);
    sm.setDepositConfig(PRICED_MIN_PROFIT, type(uint128).max, PRICED_MIN_PROFIT, PRICED_START_PRICE);
    vm.fee(PRICED_BASEFEE);
    // The quote is capped by `tx.gasprice`, so the harness has to charge one.
    vm.txGasPrice(PRICED_BASEFEE);
  }

  function _depositIntent(bytes32 _salt) internal pure returns (bytes memory) {
    return abi.encode(_field(_salt));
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
    DepositSIPA foreignImplementation = new DepositSIPA(IDepositPool(foreign), DEPOSIT_FEE);
    RegistrationSIPA foreignRegistration = new RegistrationSIPA(IDepositPool(foreign), DEPOSIT_FEE);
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
    ReentrantSIPA attacker = new ReentrantSIPA(sm, address(pool), DEPOSIT_FEE);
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
    uint256 fee = DEPOSIT_FEE;

    uint256 subsidy = _sweep(address(sipa), _depositIntent("unfunded"), "");

    assertEq(subsidy, 0, "an empty reserve quotes nothing");
    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT - fee, "the deposit still bridged");
    assertEq(underlying.balanceOf(relayer) - relayerBefore, fee, "the relayer got the fee and nothing more");
    assertEq(underlying.balanceOf(address(sipa)), 0, "the SIPA was swept");
  }

  function test_GivenAnAnswerThatWouldOverflowTheQuote_ThenTheSweepStillLands() external {
    // A positive, fresh, behind-the-block answer far above any real ETH price passes every reading check, and
    // multiplied out as one product it overflows and takes the deposit down with the quote. The rate divides down
    // before the gas leg is applied to it, so the sweep lands and the configured max is what bounds the payout.
    uint128 cap = 1 ether;
    uint128 fee = uint128(DEPOSIT_FEE);
    vm.prank(OWNER);
    sm.setDepositConfig(fee, cap, fee, PRICED_START_PRICE);
    // As one product this is `sweepGas * pricedGas * answer * 1e18`, which leaves a uint256 well below this answer.
    feed.setAnswer(1e60);

    DepositSIPA sipa = _depositSIPA(_depositIntent("absurd"));
    underlying.mint(address(sipa), DEPOSIT);
    uint256 portalBefore = underlying.balanceOf(address(portal));
    uint256 relayerBefore = underlying.balanceOf(relayer);

    uint256 subsidy = _sweep(address(sipa), _depositIntent("absurd"), "");

    assertEq(subsidy, cap, "a bad-but-valid answer is bounded by the max, not by an overflow");
    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT - fee, "the deposit still bridged");
    assertEq(underlying.balanceOf(relayer) - relayerBefore, fee + cap, "the relayer got the fee and the capped payout");
    assertEq(underlying.balanceOf(address(sipa)), 0, "the SIPA was swept");
  }

  function test_GivenFeedDecimalsPastThePowerOfTen_ThenTheSweepQuotesZeroAndLands() external {
    // `decimals()` is the feed's to report, and one whose power of ten does not fit a uint256 would revert the sweep
    // on the exponentiation. It is a bad reading, so it costs the subsidy and leaves the deposit alone.
    MockV3Aggregator wideFeed = new MockV3Aggregator(78, 1e8);
    sm = new DepositSubsidyManager(OWNER, address(portal), AggregatorV3Interface(address(wideFeed)), sipaFactory);
    underlying.mint(address(sm), 1_000_000 ether);
    uint128 fee = uint128(DEPOSIT_FEE);
    vm.prank(OWNER);
    sm.setDepositConfig(fee, type(uint128).max, fee, PRICED_START_PRICE);

    DepositSIPA sipa = _depositSIPA(_depositIntent("wide"));
    underlying.mint(address(sipa), DEPOSIT);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    uint256 subsidy = _sweep(address(sipa), _depositIntent("wide"), "");

    assertEq(subsidy, 0, "a bad reading quotes nothing");
    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT - fee, "the deposit still bridged");
    assertEq(underlying.balanceOf(address(sipa)), 0, "the SIPA was swept");
  }

  // ─── intent-keyed pricing ───

  function test_GivenADepositSweep_ThenItIsQuotedOnTheDepositConstant() external {
    DepositSIPA sipa = _depositSIPA(_depositIntent("plain"));
    underlying.mint(address(sipa), DEPOSIT);

    assertEq(
      _modeledGas(_sweep(address(sipa), _depositIntent("plain"), ""), DEPOSIT_FEE),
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
      _modeledGas(
        _sweep(address(sipa), registrationData, _regProofs(consent, auth, _noTerms())),
        registrationSIPAImplementation.DEPOSIT_FEE()
      ),
      sm.SWEEP_GAS_REGISTRATION(),
      "a registration sweep must quote off the registration constant"
    );
  }

  /// @dev The reason the two constants exist. One figure serving both under-pays whichever intent it was not sized
  ///      for, and a registration does enough extra work that the gap makes it unprofitable to relay.
  function test_GivenBothIntents_ThenTheRegistrationIsQuotedWellAboveTheDeposit() external {
    DepositSIPA plain = _depositSIPA(_depositIntent("plain"));
    underlying.mint(address(plain), DEPOSIT);
    uint256 depositQuote = _modeledGas(_sweep(address(plain), _depositIntent("plain"), ""), DEPOSIT_FEE);

    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, block.timestamp + 1 days);
    uint256 registrationQuote = _modeledGas(
      _sweep(address(sipa), registrationData, _regProofs(consent, auth, _noTerms())),
      registrationSIPAImplementation.DEPOSIT_FEE()
    );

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
