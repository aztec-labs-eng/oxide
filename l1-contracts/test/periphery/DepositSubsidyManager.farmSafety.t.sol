// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Vm} from "forge-std/Vm.sol";
import {console2} from "forge-std/console2.sol";

import {DepositSIPA, DEPOSIT_FEE} from "@periphery/DepositSIPA.sol";
import {DepositSubsidyManager} from "@periphery/DepositSubsidyManager.sol";
import {SIPAFactory} from "@periphery/SIPAFactory.sol";
import {SIPABase} from "@periphery/SIPABase.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {ISIPA} from "@periphery/interfaces/ISIPA.sol";
import {DomainAuth} from "@periphery/interfaces/INameRegistry.sol";

import {GasBurningSIPA} from "@test/periphery/GasBurningSIPA.sol";
import {SweepGasFixture} from "@test/periphery/SweepGasFixture.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";

/**
 * @notice The invariant the deposit subsidy rests on: a sweep must never be paid more gas than it really burnt. If
 *         it were, anyone could farm the subsidy by being both depositor and relayer — SIPA addresses are
 *         permissionless, so that farm is bounded by economics alone.
 *
 *         The meter is what holds the invariant. `sweepForSubsidy` clocks the sweep with `gasleft()` deltas, so the
 *         cheap regime a farmer operates in is paid cheaply and the dear regime an honest relayer meets is paid
 *         dearly, off one rule rather than two constants. What the meter cannot do is stop a farmer inflating it,
 *         so each intent's ceiling caps the reading and the two padding tests below bound what that leaves open.
 *
 *         Each test sweeps for real through `sweepForSubsidy` and rebuilds the farmer's true cost from three
 *         parts: the EIP-2028 gas of the exact calldata the sweep was submitted with, the gas the call burnt, and
 *         the EIP-3529 refund it earns back (capped at a fifth of what it burnt). The intrinsic 21,000 is
 *         deliberately left out: a farmer batches sweeps through Multicall3 until it amortizes to nothing, and the
 *         invariant has to hold there.
 *
 *         Every SIPA under measurement is deployed and funded in `setUp`, which forge runs as its own transaction.
 *         That is what makes the refund figure the mainnet one: a relayer meets a SIPA funded in an earlier block,
 *         so clearing its balance reclaims the 4,800 of a reset, not the 19,900 of a slot that also started at zero
 *         inside the same transaction. Funding in the test body inflates the refund by 15,100 and reports a cost
 *         the chain would never charge.
 *
 * @dev    The manager is priced so its quote reads out as a plain gas count: the rate the feed and the basefee make
 *         between them is a round power of ten, and the profit target equals the deposit fee so the two cancel. The
 *         cap is lifted out of reach so it never clamps the number under test.
 *
 *         Payout and cost are compared harness-local, with no `HARNESS_TO_CHAIN` correction on either side: the
 *         meter reading carries no correction of its own, so correcting only the cost would compare two scales and
 *         flatter the invariant. The chain adds work inside the metered window, which raises both sides; where the
 *         ceilings are sized against corrected costs is `DepositSubsidyManager.sweepGas.t.sol`.
 */
contract DepositSubsidyManagerFarmSafetyTest is SweepGasFixture {
  uint256 internal constant DEPOSIT = 100 ether;
  DepositSubsidyManager internal fm;

  /// @dev Deployed and funded here, in setUp's own transaction, so a measured sweep clears a balance slot that was
  ///      already non-zero when the transaction began — the state a relayer actually meets.
  DepositSIPA internal firstSipa;
  DepositSIPA internal warmSipa;
  SIPABase internal registrationSipa;
  bytes internal registrationData;

  function setUp() public virtual override {
    super.setUp();
    MockV3Aggregator feed = new MockV3Aggregator(8, PRICED_FEED_ANSWER);
    fm = new DepositSubsidyManager(OWNER, address(portal), AggregatorV3Interface(address(feed)), sipaFactory);
    underlying.mint(address(fm), 1_000_000 ether);

    vm.prank(OWNER);
    fm.setDepositConfig(PRICED_MIN_PROFIT, type(uint128).max, PRICED_MIN_PROFIT);
    vm.fee(PRICED_BASEFEE);
    // The quote is capped by `tx.gasprice`, so the harness has to charge one.
    vm.txGasPrice(PRICED_BASEFEE);

    firstSipa = _depositSIPA(_depositIntent("first"));
    underlying.mint(address(firstSipa), DEPOSIT);
    warmSipa = _depositSIPA(_depositIntent("warm"));
    underlying.mint(address(warmSipa), DEPOSIT);

    registrationData = _registrationData(NAME_HASH, defaultOwner);
    registrationSipa = _deployAndFund(registrationData, DEPOSIT);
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

  // ─── plain deposits ───

  function test_GivenFirstDepositSweep_ThenThePayoutStaysUnderTheRealCost() external {
    _assertUnderRealCost(
      _sweepCalldata(address(firstSipa), _depositIntent("first"), ""), DEPOSIT_FEE, "first deposit sweep"
    );
  }

  function test_GivenWarmResweep_ThenThePayoutStaysUnderTheRealCost() external {
    // The regime a farmer operates in: SIPA already deployed, every slot the sweep touches already warmed by an
    // earlier sweep of the same shape, so nothing is paid for the first time.
    bytes memory callData = _sweepCalldata(address(warmSipa), _depositIntent("warm"), "");

    _submit(callData);
    underlying.mint(address(warmSipa), DEPOSIT);
    _submit(callData);

    underlying.mint(address(warmSipa), DEPOSIT);
    _assertUnderRealCost(callData, DEPOSIT_FEE, "warm re-sweep");
  }

  function test_GivenRevertedSweep_ThenNothingIsPaidOut() external {
    // A sweep below the deposit fee reverts inside the Pool, after the token pull. Nothing settles: the quote and
    // the release unwind with everything else, so gas burnt on a doomed attempt buys the relayer nothing.
    bytes memory intent = _depositIntent("reverting");
    DepositSIPA sipa = _depositSIPA(intent);
    underlying.mint(address(sipa), DEPOSIT_FEE - 1);
    uint256 managerBefore = underlying.balanceOf(address(fm));
    uint256 relayerBefore = underlying.balanceOf(relayer);

    vm.prank(relayer);
    (bool ok,) = address(fm).call(_sweepCalldata(address(sipa), intent, ""));

    assertFalse(ok, "the below-fee sweep must fail");
    assertEq(underlying.balanceOf(address(fm)), managerBefore, "a failed sweep must draw nothing");
    assertEq(underlying.balanceOf(relayer), relayerBefore, "a failed sweep must pay nothing");
  }

  // ─── registrations ───

  function test_GivenATypicalRegistration_ThenThePayoutStaysUnderItsCost() external {
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, block.timestamp + 1 days);

    _assertUnderRealCost(
      _sweepCalldata(address(registrationSipa), registrationData, _regProofs(consent, auth, _noTerms())),
      registrationSIPAImplementation.DEPOSIT_FEE(),
      "typical registration sweep"
    );
  }

  /// @dev The point of keying the ceiling on the intent: a registration does enough extra work that no deposit
  ///      sweep, however it is padded, can ever draw what one draws.
  function test_GivenARegistration_ThenItIsPricedAboveAnyDepositSweep() external {
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, block.timestamp + 1 days);

    uint256 priced = _pricedGas(
      _submit(_sweepCalldata(address(registrationSipa), registrationData, _regProofs(consent, auth, _noTerms()))),
      registrationSIPAImplementation.DEPOSIT_FEE()
    );
    console2.log("registration priced gas", priced);

    assertGt(
      priced, fm.SWEEP_GAS_DEPOSIT_CEILING(), "a registration must price above everything the deposit ceiling can pay"
    );
    assertLe(
      priced, fm.SWEEP_GAS_REGISTRATION_CEILING(), "a registration priced past its own ceiling: the cap is not binding"
    );
  }

  // ─── padding ───

  function test_GivenPaddingUnderTheCeiling_ThenItEarnsTheFarmerNothing() external {
    // Under the ceiling the meter is live, so burning gas does move the payout. What it must never do is move it by
    // more than the burn cost, which is the whole of the farmer's case for padding.
    vm.mockCall(address(sipaFactory), abi.encodeWithSelector(SIPAFactory.sipaIntentOf.selector), abi.encode(1));

    // A throwaway sweep first, so the manager's own slots are warm for both measurements and the gas delta between
    // them is the padding and nothing else.
    _burnSweep(new GasBurningSIPA(address(pool), DEPOSIT_FEE, 60_000));
    (uint256 leanSubsidy, uint256 leanGas) = _burnSweep(new GasBurningSIPA(address(pool), DEPOSIT_FEE, 60_000));
    (uint256 paddedSubsidy, uint256 paddedGas) = _burnSweep(new GasBurningSIPA(address(pool), DEPOSIT_FEE, 120_000));

    uint256 pricedDelta = _pricedGas(paddedSubsidy, DEPOSIT_FEE) - _pricedGas(leanSubsidy, DEPOSIT_FEE);
    uint256 burntDelta = paddedGas - leanGas;

    console2.log("lean", leanGas, "padded", paddedGas);
    console2.log("padding priced at", pricedDelta, "padding burnt", burntDelta);
    assertGt(paddedSubsidy, leanSubsidy, "under the ceiling the meter must still be moving");
    assertLe(pricedDelta, burntDelta, "padding is paid more gas than it burns: the farmer nets the difference");
  }

  function test_GivenTwoSweepsPastTheCeiling_ThenTheyDrawTheSamePayout() external {
    // Past the ceiling the meter stops, so the exposure to padding is bounded by the ceiling rather than by the
    // budget: two sweeps that both exceed it draw the same payout however far past it they go.
    uint128 fee = uint128(DEPOSIT_FEE);
    vm.mockCall(address(sipaFactory), abi.encodeWithSelector(SIPAFactory.sipaIntentOf.selector), abi.encode(1));
    vm.fee(2 gwei);
    vm.txGasPrice(2 gwei);
    vm.prank(OWNER);
    fm.setDepositConfig(fee, type(uint128).max, fee);

    GasBurningSIPA lean = new GasBurningSIPA(address(pool), DEPOSIT_FEE, 400_000);
    GasBurningSIPA padded = new GasBurningSIPA(address(pool), DEPOSIT_FEE, 700_000);

    (uint256 leanSubsidy, uint256 leanGas) = _burnSweep(lean);
    (uint256 paddedSubsidy, uint256 paddedGas) = _burnSweep(padded);

    console2.log("lean", leanGas, "padded", paddedGas);
    assertGt(paddedGas, leanGas, "the padded sweep must really have burnt more");
    assertEq(paddedSubsidy, leanSubsidy, "burning past the ceiling must not move the payout");
  }

  /// @dev Sweep `_sipa` and report both the subsidy it drew and the gas the whole entrypoint call burnt.
  function _burnSweep(GasBurningSIPA _sipa) internal returns (uint256 subsidy, uint256 gasUsed) {
    uint256 before = gasleft();
    subsidy = fm.sweepForSubsidy(ISIPA(address(_sipa)), address(underlying), relayer, "", "");
    gasUsed = before - gasleft();
  }

  // ─── helpers ───

  function _sweepCalldata(address _sipa, bytes memory _intentData, bytes memory _proofs)
    internal
    view
    returns (bytes memory)
  {
    return abi.encodeCall(
      DepositSubsidyManager.sweepForSubsidy, (ISIPA(_sipa), address(underlying), relayer, _intentData, _proofs)
    );
  }

  /// @dev Submit `_callData` verbatim so the calldata that is priced is exactly the calldata that was sent.
  function _submit(bytes memory _callData) internal returns (uint256 subsidy) {
    vm.prank(relayer);
    (bool ok, bytes memory ret) = address(fm).call(_callData);
    require(ok, "sweep reverted");
    subsidy = abi.decode(ret, (uint256));
  }

  function _assertUnderRealCost(bytes memory _callData, uint256 _fee, string memory _label) internal {
    uint256 pricedGas = _pricedGas(_submit(_callData), _fee);
    Vm.Gas memory g = vm.lastCallGas();
    uint256 refund = uint256(int256(g.gasRefunded));
    uint256 realCost = _lastCallCost(_callData);

    console2.log(_label);
    console2.log("  priced", pricedGas, "real cost (harness)", realCost);

    assertGt(pricedGas, 0, "the manager must have quoted something to compare against");
    // Two slots set and cleared inside the sweep at 19,900 each, plus 4,800 for resetting a balance the SIPA
    // already held. A figure near 59,700 means the balance was funded inside this transaction and the harness is
    // crediting the farmer a refund the chain would not pay.
    assertLe(refund, 44_600, "refund above what a pre-funded SIPA reclaims: the fixture is measuring the wrong thing");
    assertLe(pricedGas, realCost, "the manager prices more gas than the sweep really costs");
  }
}
