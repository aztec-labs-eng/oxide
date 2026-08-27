// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Vm} from "forge-std/Vm.sol";

import {DepositFeeStore} from "@periphery/DepositFeeStore.sol";
import {DepositSubsidyManager} from "@periphery/DepositSubsidyManager.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {Math} from "@oz/utils/math/Math.sol";

import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";
import {Errors} from "@periphery/Errors.sol";

/// @notice The manager's top-level sweep entry: an EOA transacts here directly, the manager meters the whole tx
///         (intrinsic + calldata + execution), optionally deploys the clone, forwards the sweep, and refunds
///         `max(4/5 x standard schedule, EIP-7623 floor)` — each leg lower-bounds what the tx irrevocably pays.
contract DepositSubsidyManagerSweepWithRefundTest is OxidePortalBase {
  /// @dev Codeless EOA acting as both sender and origin.
  address internal sweeper = makeAddr("sweeper");
  bytes32 internal constant RECIPIENT_HASH = keccak256("recipient");
  uint256 internal constant DEPOSIT_AMOUNT = 100 ether;
  /// @dev At 0.4 gwei basefee with the 8-dec 2500e8 feed and an 18-dec token, one credited gas unit prices at
  ///      exactly 1e12 token units.
  uint256 internal constant TOKEN_PER_GAS = 1e12;

  DepositFeeStore internal feeStore;
  uint256 internal fee;
  DepositSubsidyManager internal sm;

  function setUp() public override {
    super.setUp();
    _initialize();
    feeStore = new DepositFeeStore();
    fee = feeStore.depositFee(IERC20(address(underlying)));
    vm.fee(4e8);
    MockV3Aggregator aggregator = new MockV3Aggregator(8, 2500e8);
    sm = new DepositSubsidyManager(OWNER, address(portal), aggregator);
    vm.prank(OWNER);
    // fee == approximateMinProfit == minFee: the margin and the fee cancel, so the payout is the credit itself.
    sm.setDepositConfig(uint128(fee), type(uint128).max, uint128(fee));
    underlying.mint(address(sm), 10_000 ether);
  }

  // ─── top-level enforcement ───

  function test_revertsForContractCaller() external {
    DepositSubsidyManager.SweepParams memory p = _params("");
    vm.expectRevert(Errors.DepositSubsidyManager__NotTopLevel.selector);
    sm.sweepWithRefund(p);
  }

  function test_revertsForDelegatedOrigin() external {
    // A 7702-delegated EOA carries designator code; the entry must refuse it, since a delegated origin can run an
    // inner frame whose fabricated msg.data is not the tx calldata.
    DepositSubsidyManager.SweepParams memory p = _params("");
    vm.etch(sweeper, hex"ef01001111111111111111111111111111111111111111");
    vm.prank(sweeper, sweeper);
    vm.expectRevert(Errors.DepositSubsidyManager__NotTopLevel.selector);
    sm.sweepWithRefund(p);
  }

  // ─── deploy + sweep ───

  function test_deploysCloneAndSweepsInOneCall() external {
    DepositSubsidyManager.SweepParams memory p = _params("");
    address predicted = _predict(p);
    underlying.mint(predicted, DEPOSIT_AMOUNT);
    assertEq(predicted.code.length, 0);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    vm.prank(sweeper, sweeper);
    sm.sweepWithRefund(p);

    assertGt(predicted.code.length, 0, "clone not deployed");
    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT_AMOUNT - fee);
    assertGt(underlying.balanceOf(sweeper), fee, "no refund on top of the fee");
  }

  // ─── refund bound: the property that must hold for any payload ───

  /// @dev Max-refund regime: warm resweeps of a pre-funded clone with a fat mixed payload, so the tx realizes the
  ///      full transient-slot refunds while the calldata pushes both sides of the EIP-7623 comparison. The refund
  ///      must stay below the tx-wide payment floor `max(4/5 x (21000 + 4t + exec), 21000 + 10t)` computed from
  ///      the frame's own gross gas — which never exceeds what the tx irrevocably pays.
  function test_refundNeverExceedsRealBurn_fatPayloadMaxRefunds() external {
    DepositSubsidyManager.SweepParams memory p = _params(bytes.concat(new bytes(2048), _nonzeros(2048)));
    address sipa = _predict(p);
    underlying.mint(sipa, DEPOSIT_AMOUNT);
    vm.prank(sweeper, sweeper);
    sm.sweepWithRefund(p); // cold pass deploys the clone

    for (uint256 i = 0; i < 2; i++) {
      // re-funded warm resweep: balance slots return to their tx-start original, the max-refund pattern
      underlying.mint(sipa, DEPOSIT_AMOUNT);
      uint256 before = underlying.balanceOf(sweeper);
      vm.prank(sweeper, sweeper);
      uint256 subsidy = sm.sweepWithRefund(p);
      Vm.Gas memory g = vm.lastCallGas();

      assertGt(subsidy, 0);
      assertEq(underlying.balanceOf(sweeper) - before, fee + subsidy, "payout mismatch");
      uint256 t = _tokens(abi.encodeCall(sm.sweepWithRefund, (p)));
      uint256 bound = Math.max((4 * (21_000 + 4 * t + uint256(g.gasTotalUsed))) / 5, 21_000 + 10 * t);
      assertLe(subsidy, bound * TOKEN_PER_GAS, "refund exceeds the tx payment floor");
    }
  }

  /// @dev Fat nonzero calldata drives the tx onto the refund-immune EIP-7623 floor; there the credit is exact, so
  ///      the payout equals `21000 + 10t` priced at the unit rate. Covers the token counting end to end.
  function test_floorBranchPaysExactFloorCredit() external {
    DepositSubsidyManager.SweepParams memory p = _params(_nonzeros(8192));
    address sipa = _predict(p);
    underlying.mint(sipa, DEPOSIT_AMOUNT);
    vm.prank(sweeper, sweeper);
    sm.sweepWithRefund(p); // cold pass deploys the clone

    underlying.mint(sipa, DEPOSIT_AMOUNT);
    uint256 before = underlying.balanceOf(sweeper);
    vm.prank(sweeper, sweeper);
    uint256 subsidy = sm.sweepWithRefund(p);
    Vm.Gas memory g = vm.lastCallGas();

    uint256 t = _tokens(abi.encodeCall(sm.sweepWithRefund, (p)));
    // the floor must actually be the binding branch for this payload
    assertGt(21_000 + 10 * t, (4 * (21_000 + 4 * t + uint256(g.gasTotalUsed))) / 5, "floor not binding");
    assertEq(subsidy, (21_000 + 10 * t) * TOKEN_PER_GAS, "floor credit not exact");
    assertEq(underlying.balanceOf(sweeper) - before, fee + subsidy);
  }

  // ─── quote branches (unit level) ───

  function test_refundQuoteStandardBranch() external view {
    // 4/5 x (21000 + 4 x 10k + 100k) = 128,800 beats the 121,000 floor.
    assertEq(sm.refundQuote(10_000, 100_000, fee), 128_800 * TOKEN_PER_GAS);
  }

  function test_refundQuoteFloorBranch() external view {
    // floor 21000 + 10 x 100k = 1,021,000 beats 4/5 x (21000 + 400k + 10k) = 344,800.
    assertEq(sm.refundQuote(100_000, 10_000, fee), 1_021_000 * TOKEN_PER_GAS);
  }

  function test_refundQuoteRespectsFeeFloorGate() external view {
    assertEq(sm.refundQuote(10_000, 100_000, fee - 1), 0);
  }

  // ─── cap and budget still bind ───

  function test_capBindsOnTopLevelRefund() external {
    uint128 cap = 5e16;
    vm.prank(OWNER);
    sm.setDepositConfig(uint128(fee), cap, uint128(fee));
    DepositSubsidyManager.SweepParams memory p = _params("");
    underlying.mint(_predict(p), DEPOSIT_AMOUNT);

    vm.prank(sweeper, sweeper);
    uint256 subsidy = sm.sweepWithRefund(p);

    assertEq(subsidy, cap);
    assertEq(underlying.balanceOf(sweeper), fee + cap);
  }

  function test_budgetBindsOnTopLevelRefund() external {
    vm.prank(OWNER);
    sm.defund();
    underlying.mint(address(sm), 1e15); // far below any quote at the unit rate
    DepositSubsidyManager.SweepParams memory p = _params("");
    underlying.mint(_predict(p), DEPOSIT_AMOUNT);

    vm.prank(sweeper, sweeper);
    uint256 subsidy = sm.sweepWithRefund(p);

    assertEq(subsidy, 1e15);
    assertEq(underlying.balanceOf(address(sm)), 0);
  }

  // ─── the inner pool quote is suppressed: one payout per tx ───

  function test_innerQuoteSuppressedNoDoublePayout() external {
    DepositSubsidyManager.SweepParams memory p = _params("");
    underlying.mint(_predict(p), DEPOSIT_AMOUNT);
    uint256 smBefore = underlying.balanceOf(address(sm));

    vm.prank(sweeper, sweeper);
    uint256 subsidy = sm.sweepWithRefund(p);

    // the manager's budget moved by exactly the top-level refund: the pool's inner quote paid nothing
    assertGt(subsidy, 0);
    assertEq(smBefore - underlying.balanceOf(address(sm)), subsidy);
  }

  // ─── helpers ───

  function _params(bytes memory proofs) internal view returns (DepositSubsidyManager.SweepParams memory) {
    return DepositSubsidyManager.SweepParams({
      factory: sipaFactory,
      implementation: sipaFactory.depositSIPAImplementation(),
      recoveryAddress: address(0xBEC0),
      rollupVersion: ROLLUP_VERSION,
      depositPool: address(pool),
      depositFeeStore: address(feeStore),
      resweepable: true,
      token: address(underlying),
      intentData: abi.encode(RECIPIENT_HASH),
      proofs: proofs
    });
  }

  function _predict(DepositSubsidyManager.SweepParams memory p) internal view returns (address) {
    return sipaFactory.predictSIPA(
      p.implementation,
      keccak256(p.intentData),
      p.recoveryAddress,
      p.rollupVersion,
      p.depositPool,
      p.depositFeeStore,
      p.resweepable
    );
  }

  /// @dev EIP-7623 tokens of `data`: zeros + 4x nonzeros.
  function _tokens(bytes memory data) internal pure returns (uint256 nz) {
    for (uint256 i = 0; i < data.length; i++) {
      if (data[i] != 0) nz++;
    }
    return data.length + 3 * nz;
  }

  function _nonzeros(uint256 len) internal pure returns (bytes memory out) {
    out = new bytes(len);
    for (uint256 i = 0; i < len; i++) {
      out[i] = 0xFF;
    }
  }
}
