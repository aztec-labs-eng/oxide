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

/// @notice Coverage for the gas `DepositSubsidyManager.sweepForSubsidy` measures and prices.
///
///         The window encloses the whole `SIPA.sweep` call, so it covers the intent's own work as well as the
///         deposit — everything except the manager's gate before it and the payout after.
///
/// @dev    The manager is priced so its quote reads out as a plain gas count: the ETH/USD feed answers $1, the
///         basefee is 1 wei, and the profit target equals the deposit fee so the two cancel. What a test reads back
///         is therefore the modeled gas — the measurement with the refund allowance already taken off.
contract DepositSubsidyManagerMeasuredGasTest is RegistrationTestBase {
  uint256 internal constant DEPOSIT = 100 ether;

  /// @dev Gas the entrypoint spends outside the window — its gate and the payout — plus the refund allowance the
  ///      model hands back. The modeled figure must land inside this much of the whole call.
  uint256 internal constant OUTSIDE_ALLOWANCE = 120_000;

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
    vm.mockCall(address(sipaFactory), abi.encodeWithSelector(SIPAFactory.isBlessed.selector), abi.encode(true));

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

  // ─── measurement ───

  function test_GivenDepositSweep_ThenModeledGasIsTheSweepMinusWhatSitsOutsideTheWindow() external {
    DepositSIPA sipa = _depositSIPA(_depositIntent("plain"));
    underlying.mint(address(sipa), DEPOSIT);

    uint256 before = gasleft();
    uint256 modeled = _sweep(address(sipa), _depositIntent("plain"), "");
    uint256 usedByCall = before - gasleft();

    console2.log("deposit sweep: modeled", modeled, "call", usedByCall);
    assertLe(modeled, usedByCall, "modeled gas cannot exceed the gas the call actually burnt");
    assertGe(modeled, usedByCall - OUTSIDE_ALLOWANCE, "modeled gas must cover the sweep, not just part of it");
  }

  function test_GivenRegistrationSweep_ThenModeledGasCarriesTheIntentWork() external {
    DepositSIPA plain = _depositSIPA(_depositIntent("plain"));
    underlying.mint(address(plain), DEPOSIT);
    uint256 depositModeled = _sweep(address(plain), _depositIntent("plain"), "");

    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, block.timestamp + 1 days);

    uint256 before = gasleft();
    uint256 registrationModeled = _sweep(address(sipa), registrationData, _regProofs(consent, auth, _noTerms()));
    uint256 usedByCall = before - gasleft();

    console2.log("registration sweep: modeled", registrationModeled, "call", usedByCall);
    console2.log("registration over deposit", registrationModeled - depositModeled);

    // The registration writes two registries and deploys a 4337 account, all of it inside `_execute` — which runs
    // before the deposit pool is reached. Only a window around the whole sweep sees that work.
    assertGt(registrationModeled, depositModeled * 2, "the intent's work is missing from the measurement");
    assertLe(registrationModeled, usedByCall, "modeled gas cannot exceed the gas the call actually burnt");
    assertGe(registrationModeled, usedByCall - OUTSIDE_ALLOWANCE, "modeled gas must cover the whole sweep");
  }

  function test_GivenFailedAttemptBeforeIt_ThenTheSweepIsQuotedAsIfItWereTheFirst() external {
    // A relayer that burns gas on a doomed attempt and retries is quoted on the attempt that landed. The failed
    // one reverted, so both the state it touched and the gas it burnt are outside the retry's window.
    DepositSIPA sipa = _depositSIPA(_depositIntent("retry"));
    // Warm-up sweep, so the comparison runs against steady-state slots either way.
    underlying.mint(address(sipa), DEPOSIT);
    _sweep(address(sipa), _depositIntent("retry"), "");

    uint256 snapshot = vm.snapshotState();

    underlying.mint(address(sipa), DEPOSIT);
    uint256 cleanModeled = _sweep(address(sipa), _depositIntent("retry"), "");

    vm.revertToState(snapshot);

    // A sweep of a balance below the deposit fee reverts inside the Pool, after the token pull and the portal
    // resolution have already run.
    underlying.mint(address(sipa), feeStore.depositFee(underlying) - 1);
    uint256 before = gasleft();
    (bool ok,) = address(sm)
      .call(
        abi.encodeCall(
          sm.sweepForSubsidy, (ISIPA(address(sipa)), address(underlying), relayer, _depositIntent("retry"), bytes(""))
        )
      );
    uint256 failedAttemptGas = before - gasleft();
    assertFalse(ok, "the below-fee sweep must fail");
    assertGt(failedAttemptGas, 20_000, "the failing attempt must cost real gas");

    underlying.mint(address(sipa), DEPOSIT - feeStore.depositFee(underlying) + 1);
    uint256 retryModeled = _sweep(address(sipa), _depositIntent("retry"), "");

    console2.log("clean", cleanModeled, "retry after failure", retryModeled);
    assertApproxEqAbs(retryModeled, cleanModeled, 2500, "failed-attempt gas leaked into the measurement");
  }
}
