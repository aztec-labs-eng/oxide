// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {DepositFeeStore} from "@periphery/DepositFeeStore.sol";
import {Pool, BOLD, USDC, USDT} from "@periphery/Pool.sol";
import {DepositSubsidyManager} from "@periphery/DepositSubsidyManager.sol";
import {IDepositSubsidyManager} from "@periphery/interfaces/IDepositSubsidyManager.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {OxidePortal} from "@core/OxidePortal.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {IRegistry} from "@aztec/governance/interfaces/IRegistry.sol";
import {IVerifier} from "@aztec/core/interfaces/IVerifier.sol";
import {TestERC20} from "@aztec/mock/TestERC20.sol";

import {MainnetForkFixture} from "@test/fork/MainnetForkFixture.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";
import {ZeroFeeStore} from "@test/periphery/Pool.deposit.t.sol";
import {Errors} from "@periphery/Errors.sol";

/// @dev Quotes nothing so swap tests against a Portal the base subsidy manager is not pinned to stay independent
///      of subsidy configuration.
contract ZeroSubsidyManager is IDepositSubsidyManager {
  function depositSubsidy(address, IERC20, uint256) external pure returns (uint256) {
    return 0;
  }

  function release(IERC20, uint256, address) external {}
}

/// @notice Swap path of `Pool.relayedDeposit` on a mainnet fork: USDC/USDT without a Portal of their own are
///         swapped into BOLD through the real Curve pools the Pool hardcodes, then the fee/subsidy/deposit flow
///         runs denominated in BOLD. Pinned to `FORK_BLOCK` so liquidity and the EMA anchor are stable; state is
///         seeded from the vendored fixture (see `MainnetForkFixture`).
contract PoolDepositSwapForkTest is MainnetForkFixture {
  using SafeERC20 for IERC20;

  uint256 internal constant AMOUNT_6DEC = 2500e6;
  /// @dev At `FORK_BLOCK` the BOLD/USDC pool holds ~3.6M BOLD, so this executes >0.5% below the EMA anchor.
  uint256 internal constant BAND_BREAKING_AMOUNT = 3_000_000e6;

  address internal depositor = makeAddr("depositor");
  address internal relayer = makeAddr("relayer");
  bytes32 internal constant RECIPIENT_HASH = keccak256("recipient");

  OxidePortal internal boldPortal;
  ZeroSubsidyManager internal zeroSubsidy;
  DepositFeeStore internal feeStore;
  uint256 internal fee;

  function setUp() public override {
    _selectMainnetFork();
    super.setUp();

    boldPortal = _buildPortal(address(BOLD));
    vm.startPrank(OWNER);
    pool.registerPortal(ITippedPortal(address(boldPortal)));
    boldPortal.initialize(L2_PORTAL);
    vm.stopPrank();

    zeroSubsidy = new ZeroSubsidyManager();
    feeStore = new DepositFeeStore();
    fee = feeStore.depositFee(BOLD);

    deal(address(USDC), depositor, BAND_BREAKING_AMOUNT);
    deal(address(USDT), depositor, AMOUNT_6DEC);
    vm.startPrank(depositor);
    USDC.forceApprove(address(pool), type(uint256).max);
    USDT.forceApprove(address(pool), type(uint256).max);
    vm.stopPrank();
  }

  function test_GivenUsdc_WhenDeposited_ThenSwappedAmountMinusFeeForwarded() external {
    uint256 curveUsdcBefore = USDC.balanceOf(address(pool.BOLD_USDC_POOL()));

    vm.prank(depositor);
    (,, uint256 forwardedAmount) =
      pool.relayedDeposit(address(USDC), relayer, AMOUNT_6DEC, RECIPIENT_HASH, address(zeroSubsidy), address(feeStore));

    assertEq(BOLD.balanceOf(address(boldPortal)), forwardedAmount);
    // Near-parity execution through the real liquidity.
    assertGt(forwardedAmount + fee, 2450e18);
    assertLt(forwardedAmount + fee, 2550e18);
    // Fee lands on the relayer in BOLD; the sent token goes to the Curve pool, none of the route sticks to the Pool.
    assertEq(BOLD.balanceOf(relayer), fee);
    assertEq(USDC.balanceOf(relayer), 0);
    assertEq(USDC.balanceOf(address(pool.BOLD_USDC_POOL())) - curveUsdcBefore, AMOUNT_6DEC);
    assertEq(USDC.balanceOf(address(pool)), 0);
    assertEq(BOLD.balanceOf(address(pool)), 0);
  }

  function test_GivenUsdt_WhenDeposited_ThenRoutesThroughThreePool() external {
    vm.prank(depositor);
    (,, uint256 forwardedAmount) =
      pool.relayedDeposit(address(USDT), relayer, AMOUNT_6DEC, RECIPIENT_HASH, address(zeroSubsidy), address(feeStore));

    assertEq(BOLD.balanceOf(address(boldPortal)), forwardedAmount);
    assertGt(forwardedAmount + fee, 2450e18);
    assertLt(forwardedAmount + fee, 2550e18);
    assertEq(BOLD.balanceOf(relayer), fee);
    // No residue on the Pool in any token of the two-hop route.
    assertEq(USDT.balanceOf(address(pool)), 0);
    assertEq(USDC.balanceOf(address(pool)), 0);
    assertEq(BOLD.balanceOf(address(pool)), 0);
  }

  function test_GivenDonatedUsdc_WhenUsdtDeposited_ThenDonationIsNotSwapped() external {
    uint256 donation = 1_000_000e6;
    deal(address(USDC), address(pool), donation);

    vm.prank(depositor);
    (,, uint256 forwardedAmount) =
      pool.relayedDeposit(address(USDT), relayer, AMOUNT_6DEC, RECIPIENT_HASH, address(zeroSubsidy), address(feeStore));

    assertGt(forwardedAmount + fee, 2450e18);
    assertLt(forwardedAmount + fee, 2550e18);
    assertEq(USDC.balanceOf(address(pool)), donation);
  }

  function test_GivenUsdc_WhenDeposited_ThenExecutionTracksEmaAnchor() external {
    // `price_oracle(0)` must be the USDC-in-BOLD price: a parity-sized swap lands within a fee-plus-drift margin
    // of the EMA-implied output, but outside it if the convention were inverted while BOLD trades off par.
    uint256 ema = pool.BOLD_USDC_POOL().price_oracle(0);

    vm.prank(depositor);
    (,, uint256 forwardedAmount) =
      pool.relayedDeposit(address(USDC), relayer, AMOUNT_6DEC, RECIPIENT_HASH, address(zeroSubsidy), address(feeStore));

    assertApproxEqRel(forwardedAmount + fee, (AMOUNT_6DEC * 1e12 * ema) / 1e18, 0.0025e18);
  }

  function test_GivenExecutionBelowEmaBand_WhenDeposited_ThenReverts() external {
    vm.expectRevert("Exchange resulted in fewer coins than expected");
    vm.prank(depositor);
    pool.relayedDeposit(
      address(USDC), relayer, BAND_BREAKING_AMOUNT, RECIPIENT_HASH, address(zeroSubsidy), address(feeStore)
    );
  }

  function test_GivenUsdc_WhenDeposited_ThenGasPricedSubsidyPaidInBold() external {
    // Same pricing setup as the direct-path gas test; USDC draws the manager's hardcoded swap-route gas.
    vm.fee(4e8);
    MockV3Aggregator aggregator = new MockV3Aggregator(8, 2500e8);
    DepositSubsidyManager sm = new DepositSubsidyManager(OWNER, address(boldPortal), aggregator);
    vm.prank(OWNER);
    sm.setDepositConfig(uint128(fee), type(uint128).max, uint128(fee));
    uint256 subsidy = 205_000 * 1e12;
    deal(address(BOLD), address(sm), subsidy);

    vm.prank(depositor);
    pool.relayedDeposit(address(USDC), relayer, AMOUNT_6DEC, RECIPIENT_HASH, address(sm), address(feeStore));

    assertEq(BOLD.balanceOf(relayer), fee + subsidy);
    assertEq(BOLD.balanceOf(address(sm)), 0);
    assertEq(USDC.balanceOf(relayer), 0);
  }

  function test_GivenSwapOutputBelowFee_WhenDeposited_ThenReverts() external {
    // 0.2 USDC swaps to ~0.2 BOLD, below the 0.25 BOLD fee.
    vm.expectPartialRevert(Errors.Pool__DepositBelowFee.selector);
    vm.prank(depositor);
    pool.relayedDeposit(address(USDC), relayer, 2e5, RECIPIENT_HASH, address(zeroSubsidy), address(feeStore));
  }

  function test_GivenTokenOutsideRoute_WhenDeposited_ThenReverts() external {
    TestERC20 other = new TestERC20("Other", "OTH", address(this));
    other.mint(depositor, AMOUNT_6DEC);
    vm.prank(depositor);
    other.approve(address(pool), type(uint256).max);

    vm.expectRevert(abi.encodeWithSelector(Errors.Pool__NoPortalForToken.selector, address(other)));
    vm.prank(depositor);
    pool.relayedDeposit(address(other), relayer, AMOUNT_6DEC, RECIPIENT_HASH, address(zeroSubsidy), address(feeStore));
  }

  function test_GivenNonMainnetChain_WhenUsdcDeposited_ThenReverts() external {
    vm.chainId(31_337);

    vm.expectRevert(abi.encodeWithSelector(Errors.Pool__NoPortalForToken.selector, address(USDC)));
    vm.prank(depositor);
    pool.relayedDeposit(address(USDC), relayer, AMOUNT_6DEC, RECIPIENT_HASH, address(zeroSubsidy), address(feeStore));
  }

  function test_GivenPortalForUsdc_WhenDeposited_ThenDirectPathWins() external {
    OxidePortal usdcPortal = _buildPortal(address(USDC));
    vm.startPrank(OWNER);
    pool.registerPortal(ITippedPortal(address(usdcPortal)));
    usdcPortal.initialize(L2_PORTAL);
    vm.stopPrank();
    ZeroFeeStore zeroFee = new ZeroFeeStore();
    uint256 curveUsdcBefore = USDC.balanceOf(address(pool.BOLD_USDC_POOL()));

    vm.prank(depositor);
    (,, uint256 forwardedAmount) =
      pool.relayedDeposit(address(USDC), relayer, AMOUNT_6DEC, RECIPIENT_HASH, address(zeroSubsidy), address(zeroFee));

    assertEq(forwardedAmount, AMOUNT_6DEC);
    assertEq(USDC.balanceOf(address(usdcPortal)), AMOUNT_6DEC);
    assertEq(USDC.balanceOf(address(pool.BOLD_USDC_POOL())), curveUsdcBefore);
    assertEq(BOLD.balanceOf(address(boldPortal)), 0);
  }

  function test_GivenNoBoldPortal_WhenUsdcDeposited_ThenReverts() external {
    Pool freshPool = new Pool(IRollup(address(rollup)), OWNER);
    vm.prank(depositor);
    USDC.forceApprove(address(freshPool), type(uint256).max);

    vm.expectRevert(abi.encodeWithSelector(Errors.Pool__NoPortalForToken.selector, address(BOLD)));
    vm.prank(depositor);
    freshPool.relayedDeposit(
      address(USDC), relayer, AMOUNT_6DEC, RECIPIENT_HASH, address(zeroSubsidy), address(feeStore)
    );
  }

  function test_HardcodedCoinIndicesMatchMainnetPools() external view {
    assertEq(pool.BOLD_USDC_POOL().coins(0), address(BOLD));
    assertEq(pool.BOLD_USDC_POOL().coins(1), address(USDC));
    assertEq(pool.THREE_POOL().coins(1), address(USDC));
    assertEq(pool.THREE_POOL().coins(2), address(USDT));
  }

  function _buildPortal(address _underlying) internal returns (OxidePortal) {
    return new OxidePortal(
      OWNER,
      address(pool),
      certManager,
      nitroValidator,
      IERC20(_underlying),
      IRegistry(address(registry)),
      ROLLUP_VERSION,
      OxidePortal.RefundVerifiers({
        frozenNotes: IVerifier(address(frozenNotesRefundVerifier)),
        frozenDeposit: IVerifier(address(frozenDepositRefundVerifier)),
        unprocessedDeposit: IVerifier(address(unprocessedDepositRefundVerifier))
      }),
      RATE,
      GLOBAL_LIMIT
    );
  }
}
