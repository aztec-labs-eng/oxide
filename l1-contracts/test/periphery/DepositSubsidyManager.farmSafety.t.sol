// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Vm} from "forge-std/Vm.sol";
import {console2} from "forge-std/console2.sol";

import {DepositSIPA} from "@periphery/DepositSIPA.sol";
import {DepositSubsidyManager} from "@periphery/DepositSubsidyManager.sol";
import {SIPAFactory} from "@periphery/SIPAFactory.sol";
import {SIPABase} from "@periphery/SIPABase.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {ISIPA} from "@periphery/interfaces/ISIPA.sol";
import {DomainAuth} from "@periphery/interfaces/INameRegistry.sol";

import {SweepGasFixture} from "@test/periphery/SweepGasFixture.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";

/// @dev A "SIPA" whose sweep does nothing but burn a fixed amount of gas, so a test can price padding on its own.
contract GasBurningSIPA {
  address internal immutable POOL;
  address internal immutable FEE_STORE;
  uint256 internal immutable BURN;

  constructor(address _pool, address _feeStore, uint256 _burn) {
    POOL = _pool;
    FEE_STORE = _feeStore;
    BURN = _burn;
  }

  function depositPool() external view returns (address) {
    return POOL;
  }

  function depositFeeStore() external view returns (address) {
    return FEE_STORE;
  }

  function sweep(address, address, bytes calldata, bytes calldata) external view {
    require(gasleft() > BURN + 5000, "not enough gas to burn");
    uint256 stop = gasleft() - BURN;
    while (gasleft() > stop) {}
  }
}

/**
 * @notice The invariant the deposit constant rests on: the manager must never price a deposit sweep above what the
 *         cheapest achievable one really costs. If it did, anyone could farm the subsidy by being both depositor and
 *         relayer — SIPA addresses are permissionless, so that farm is bounded by economics alone.
 *
 *         A registration is bounded instead by how many NameClaims the operator has issued, which is why its
 *         constant is deliberately pinned above the cheapest registration and why the test below asserts the gap
 *         rather than denying it. See the constant's own docs on `DepositSubsidyManager`.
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
 * @dev    The manager is priced so its quote reads out as a plain gas count: the ETH/USD feed answers $1, the
 *         basefee is two wei against a one-wei floor, and the profit target equals the deposit fee so the two
 *         cancel. The cap is lifted out of reach so it never clamps the number under test.
 *
 *         The harness understates a real sweep — its mock rollup and registry reads are cheaper than the deployed
 *         ones — so a constant that clears the invariant here clears it on chain by more. What the harness costs
 *         against the chain is calibrated in `DepositSubsidyManager.sweepGas.t.sol`, which is where the constants
 *         are sized; this suite asserts the property, not the figure.
 */
contract DepositSubsidyManagerFarmSafetyTest is SweepGasFixture {
  uint256 internal constant DEPOSIT = 100 ether;
  /// @dev One wei of floor under a two-wei basefee: the smallest config the setter accepts, and the priced rate is
  ///      still one, so a quote reads out as a plain gas count.
  uint128 internal constant START_PRICE = 1;
  uint256 internal constant BASEFEE = 2;

  DepositSubsidyManager internal fm;

  /// @dev Deployed and funded here, in setUp's own transaction, so a measured sweep clears a balance slot that was
  ///      already non-zero when the transaction began — the state a relayer actually meets.
  DepositSIPA internal firstSipa;
  DepositSIPA internal warmSipa;
  SIPABase internal registrationSipa;
  bytes internal registrationData;

  function setUp() public virtual override {
    super.setUp();
    // $1 per ETH on an 8-decimal feed and an 18-decimal token: the quote reads out as gas.
    MockV3Aggregator feed = new MockV3Aggregator(8, 1e8);
    fm = new DepositSubsidyManager(OWNER, address(portal), AggregatorV3Interface(address(feed)), sipaFactory);
    underlying.mint(address(fm), 1_000_000 ether);

    uint128 fee = uint128(feeStore.depositFee(underlying));
    vm.prank(OWNER);
    fm.setDepositConfig(fee, type(uint128).max, fee, START_PRICE);
    vm.fee(BASEFEE);
    // The quote is capped by `tx.gasprice`, so the harness has to charge one.
    vm.txGasPrice(BASEFEE);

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

  function test_GivenFirstDepositSweep_ThenModelStaysUnderTheRealCost() external {
    _assertUnderRealCost(_sweepCalldata(address(firstSipa), _depositIntent("first"), ""), "first deposit sweep");
  }

  function test_GivenWarmResweep_ThenModelStaysUnderTheRealCost() external {
    // The regime a farmer operates in: SIPA already deployed, every slot the sweep touches already warmed by an
    // earlier sweep of the same shape, so nothing is paid for the first time.
    bytes memory callData = _sweepCalldata(address(warmSipa), _depositIntent("warm"), "");

    _submit(callData);
    underlying.mint(address(warmSipa), DEPOSIT);
    _submit(callData);

    underlying.mint(address(warmSipa), DEPOSIT);
    _assertUnderRealCost(callData, "warm re-sweep");
  }

  function test_GivenRevertedSweep_ThenNothingIsPaidOut() external {
    // A sweep below the deposit fee reverts inside the Pool, after the token pull. Nothing settles: the quote and
    // the release unwind with everything else, so gas burnt on a doomed attempt buys the relayer nothing.
    bytes memory intent = _depositIntent("reverting");
    DepositSIPA sipa = _depositSIPA(intent);
    underlying.mint(address(sipa), feeStore.depositFee(underlying) - 1);
    uint256 managerBefore = underlying.balanceOf(address(fm));
    uint256 relayerBefore = underlying.balanceOf(relayer);

    vm.prank(relayer);
    (bool ok,) = address(fm).call(_sweepCalldata(address(sipa), intent, ""));

    assertFalse(ok, "the below-fee sweep must fail");
    assertEq(underlying.balanceOf(address(fm)), managerBefore, "a failed sweep must draw nothing");
    assertEq(underlying.balanceOf(relayer), relayerBefore, "a failed sweep must pay nothing");
  }

  // ─── registrations ───

  function test_GivenATypicalRegistration_ThenTheModelStaysUnderItsCost() external {
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, block.timestamp + 1 days);

    _assertUnderRealCost(
      _sweepCalldata(address(registrationSipa), registrationData, _regProofs(consent, auth, _noTerms())),
      "typical registration sweep"
    );
  }

  /// @dev The accepted exposure, asserted rather than assumed: the registration constant sits above what a
  ///      registration can be made to cost, so whoever drives one collects the difference. It is bounded by the
  ///      NameClaim the operator had to sign for it, and the test fails if it ever stops being bounded by the cap.
  function test_GivenARegistration_ThenTheModelPricesAboveTheCheapestOne() external {
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, block.timestamp + 1 days);

    uint256 modeled =
      _submit(_sweepCalldata(address(registrationSipa), registrationData, _regProofs(consent, auth, _noTerms())));
    console2.log("registration modeled gas", modeled);

    assertEq(modeled, fm.SWEEP_GAS_REGISTRATION(), "a registration is quoted on its own constant");
    assertGt(modeled, fm.SWEEP_GAS_DEPOSIT(), "and above the deposit one, which is the point of keying on intent");
  }

  // ─── padding ───

  function test_GivenASweepThatBurnsMoreGas_ThenItEarnsNothingExtra() external {
    // With the quote keyed on the intent rather than on a measurement, burning gas inside the sweep cannot move the
    // payout at all — the hole the start price used to be the only guard against is closed by construction.
    uint128 fee = uint128(feeStore.depositFee(underlying));
    vm.mockCall(address(sipaFactory), abi.encodeWithSelector(SIPAFactory.sipaIntentOf.selector), abi.encode(1));
    vm.fee(2 gwei);
    vm.txGasPrice(2 gwei);
    vm.prank(OWNER);
    fm.setDepositConfig(fee, type(uint128).max, fee, 0.01 gwei);

    GasBurningSIPA lean = new GasBurningSIPA(address(pool), address(feeStore), 400_000);
    GasBurningSIPA padded = new GasBurningSIPA(address(pool), address(feeStore), 700_000);

    (uint256 leanSubsidy, uint256 leanGas) = _burnSweep(lean);
    (uint256 paddedSubsidy, uint256 paddedGas) = _burnSweep(padded);

    console2.log("lean", leanGas, "padded", paddedGas);
    assertGt(paddedGas, leanGas, "the padded sweep must really have burnt more");
    assertEq(paddedSubsidy, leanSubsidy, "burning gas must not move the payout");
  }

  // ─── the start price ───

  function test_GivenGasBelowTheStartPrice_ThenNoSubsidy() external {
    uint128 fee = uint128(feeStore.depositFee(underlying));
    vm.prank(OWNER);
    fm.setDepositConfig(fee, type(uint128).max, fee, 1 gwei);
    vm.fee(0.5 gwei);
    vm.txGasPrice(0.5 gwei);

    assertEq(_submit(_sweepCalldata(address(firstSipa), _depositIntent("first"), "")), 0);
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

  function _assertUnderRealCost(bytes memory _callData, string memory _label) internal {
    uint256 modeledGas = _submit(_callData);
    Vm.Gas memory g = vm.lastCallGas();
    uint256 refund = uint256(int256(g.gasRefunded));
    uint256 realCost = _lastCallChainCost(_callData);

    console2.log(_label);
    console2.log("  modeled", modeledGas, "real cost (chain)", realCost);

    assertGt(modeledGas, 0, "the manager must have quoted something to compare against");
    // Two slots set and cleared inside the sweep at 19,900 each, plus 4,800 for resetting a balance the SIPA
    // already held. A figure near 59,700 means the balance was funded inside this transaction and the harness is
    // crediting the farmer a refund the chain would not pay.
    assertLe(refund, 44_600, "refund above what a pre-funded SIPA reclaims: the fixture is measuring the wrong thing");
    assertLe(modeledGas, realCost, "the manager models more gas than the sweep really costs");
  }
}
