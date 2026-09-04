// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Vm} from "forge-std/Vm.sol";
import {console2} from "forge-std/console2.sol";

import {DepositSIPA} from "@periphery/DepositSIPA.sol";
import {DepositSubsidyManager} from "@periphery/DepositSubsidyManager.sol";
import {SIPABase} from "@periphery/SIPABase.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {ISIPA} from "@periphery/interfaces/ISIPA.sol";
import {DomainAuth} from "@periphery/interfaces/INameRegistry.sol";

import {RegistrationTestBase} from "@test/periphery/registration/RegistrationTestBase.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";

/// @dev Blesses every caller, so a test can drive `sweepForSubsidy` with a contract the real resolver would reject.
contract PermissiveResolver {
  function isSIPA(address) external pure returns (bool) {
    return true;
  }
}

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
 * @notice The invariant the whole measured-gas model rests on: the manager must never price more gas than the sweep
 *         really costs. If it did, anyone could farm the subsidy by being both depositor and relayer — see the
 *         security note on `DepositSubsidyManager`.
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
 *         Biases, all in the strict direction: the harness's mock Inbox and rollup reads are cheaper than the real
 *         ones, and the refund is subtracted in full at the cap rather than at the smaller amount a batch of mixed
 *         work would realize.
 */
contract DepositSubsidyManagerFarmSafetyTest is RegistrationTestBase {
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
    fm = new DepositSubsidyManager(OWNER, address(portal), AggregatorV3Interface(address(feed)));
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
    return abi.encode(_salt);
  }

  function _depositSIPA(bytes memory _intent) internal returns (DepositSIPA) {
    return DepositSIPA(
      sipaFactory.deploySIPA(
        sipaFactory.depositSIPAImplementation(), keccak256(_intent), makeAddr("recovery"), ROLLUP_VERSION, true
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

  function test_GivenRegistrationSweep_ThenModelStaysUnderTheRealCost() external {
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, block.timestamp + 1 days);

    _assertUnderRealCost(
      _sweepCalldata(address(registrationSipa), registrationData, _regProofs(consent, auth, _noTerms())),
      "registration sweep"
    );
  }

  /// @dev The dearest intent the deposit path runs, measured here so a future one that outgrows the manager's
  ///      ceiling shows up as a failing test rather than as a silently under-paid relayer.
  function test_GivenTheDearestIntent_ThenItStaysUnderThePricedGasCeiling() external {
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, block.timestamp + 1 days);

    uint256 modeled =
      _submit(_sweepCalldata(address(registrationSipa), registrationData, _regProofs(consent, auth, _noTerms())));
    console2.log("registration modeled gas", modeled, "ceiling", fm.MAX_PRICED_SWEEP_GAS());

    assertLt(modeled, fm.MAX_PRICED_SWEEP_GAS() / 2, "the ceiling must keep clear headroom over the dearest intent");
  }

  // ─── the start price ───

  function test_GivenTheStartPrice_ThenPaddingGasCostsMoreThanItEarns() external {
    // The relayer tips nothing and the quote prices no tip, so the floor is the only thing standing between padding
    // and break-even. Both sweeps burn well over 300,000, where the refund allowance is flat, so it cancels out of
    // the difference and the property is shown on the floor alone.
    uint256 gasPrice = 2 gwei;
    uint128 startPrice = 0.01 gwei;
    uint128 fee = uint128(feeStore.depositFee(underlying));

    PermissiveResolver permissive = new PermissiveResolver();
    vm.prank(OWNER);
    nameRegistry.updateResolver(address(permissive));
    vm.fee(gasPrice);
    vm.txGasPrice(gasPrice);

    GasBurningSIPA lean = new GasBurningSIPA(address(pool), address(feeStore), 400_000);
    GasBurningSIPA padded = new GasBurningSIPA(address(pool), address(feeStore), 700_000);

    // At the smallest floor the setter accepts, the quote pays for the padded gas at all but a wei of the rate the
    // relayer paid for it: padding is free at that margin, which is the hole a real floor closes.
    vm.prank(OWNER);
    fm.setDepositConfig(fee, type(uint128).max, fee, 1);
    (uint256 earnedFlat, uint256 paddedGasFlat) = _paddingDelta(lean, padded);
    assertApproxEqRel(
      earnedFlat, paddedGasFlat * gasPrice, 0.02e18, "at a one-wei floor, padding is reimbursed at cost"
    );

    vm.prank(OWNER);
    fm.setDepositConfig(fee, type(uint128).max, fee, startPrice);
    (uint256 earned, uint256 paddedGas) = _paddingDelta(lean, padded);
    console2.log("padding: earned", earned, "cost", paddedGas * gasPrice);

    assertLt(earned, paddedGas * gasPrice, "padding must never pay for itself");
    // And the shortfall is exactly the floor's rate over the gas that was padded.
    assertApproxEqRel(paddedGas * gasPrice - earned, paddedGas * startPrice, 0.02e18, "shortfall is the floor's rate");
  }

  /// @dev What the padded sweep earns over the lean one, and the gas it burnt to do it. Both are swept once
  ///      first, so the pair under measurement differ by the padding alone and not by what one of them warmed.
  function _paddingDelta(GasBurningSIPA _lean, GasBurningSIPA _padded)
    internal
    returns (uint256 earned, uint256 paddedGas)
  {
    _burnSweep(_lean);
    _burnSweep(_padded);
    (uint256 leanSubsidy, uint256 leanGas) = _burnSweep(_lean);
    (uint256 paddedSubsidy, uint256 paddedGasUsed) = _burnSweep(_padded);
    return (paddedSubsidy - leanSubsidy, paddedGasUsed - leanGas);
  }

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

    uint256 burnt = uint256(g.gasTotalUsed);
    uint256 refund = uint256(int256(g.gasRefunded));
    uint256 capped = refund < burnt / 5 ? refund : burnt / 5;
    uint256 realCost = _calldataGas(_callData) + burnt - capped;

    console2.log(_label);
    console2.log("  modeled", modeledGas, "burnt", burnt);
    console2.log("  refund", refund, "real cost", realCost);

    assertGt(modeledGas, 0, "the manager must have quoted something to compare against");
    // Two slots set and cleared inside the sweep at 19,900 each, plus 4,800 for resetting a balance the SIPA
    // already held. A figure near 59,700 means the balance was funded inside this transaction and the harness is
    // crediting the farmer a refund the chain would not pay.
    assertLe(refund, 44_600, "refund above what a pre-funded SIPA reclaims: the fixture is measuring the wrong thing");
    assertLe(modeledGas, realCost, "the manager models more gas than the sweep really costs");
  }

  /// @dev EIP-2028 calldata gas: 16 per non-zero byte, 4 per zero byte.
  function _calldataGas(bytes memory _data) internal pure returns (uint256 total) {
    for (uint256 i = 0; i < _data.length; i++) {
      total += _data[i] == 0 ? 4 : 16;
    }
  }
}
