// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {DepositFeeStore} from "@periphery/DepositFeeStore.sol";
import {SIPA} from "@periphery/SIPA.sol";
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

  address internal relayer = makeAddr("relayer");

  /// @dev Bumped per SIPA so each one gets a distinct commitment, hence a distinct clone address.
  uint256 internal sipaNonce;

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
  }

  function test_GivenUsdc_WhenDeposited_ThenSwappedAmountMinusFeeForwarded() external {
    uint256 curveUsdcBefore = USDC.balanceOf(address(pool.BOLD_USDC_POOL()));

    _sweep(_sipa(address(pool), address(feeStore)), USDC, AMOUNT_6DEC, address(zeroSubsidy));
    uint256 forwardedAmount = BOLD.balanceOf(address(boldPortal));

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
    _sweep(_sipa(address(pool), address(feeStore)), USDT, AMOUNT_6DEC, address(zeroSubsidy));
    uint256 forwardedAmount = BOLD.balanceOf(address(boldPortal));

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

    _sweep(_sipa(address(pool), address(feeStore)), USDT, AMOUNT_6DEC, address(zeroSubsidy));
    uint256 forwardedAmount = BOLD.balanceOf(address(boldPortal));

    assertGt(forwardedAmount + fee, 2450e18);
    assertLt(forwardedAmount + fee, 2550e18);
    assertEq(USDC.balanceOf(address(pool)), donation);
  }

  function test_GivenUsdc_WhenDeposited_ThenExecutionTracksEmaAnchor() external {
    // `price_oracle(0)` must be the USDC-in-BOLD price: a parity-sized swap lands within a fee-plus-drift margin
    // of the EMA-implied output, but outside it if the convention were inverted while BOLD trades off par.
    uint256 ema = pool.BOLD_USDC_POOL().price_oracle(0);

    _sweep(_sipa(address(pool), address(feeStore)), USDC, AMOUNT_6DEC, address(zeroSubsidy));
    uint256 forwardedAmount = BOLD.balanceOf(address(boldPortal));

    assertApproxEqRel(forwardedAmount + fee, (AMOUNT_6DEC * 1e12 * ema) / 1e18, 0.0025e18);
  }

  function test_GivenExecutionBelowEmaBand_WhenDeposited_ThenReverts() external {
    SIPA sipa = _sipa(address(pool), address(feeStore));
    deal(address(USDC), address(sipa), BAND_BREAKING_AMOUNT);

    vm.expectRevert("Exchange resulted in fewer coins than expected");
    sipa.sweep(address(USDC), relayer, address(zeroSubsidy));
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

    _sweep(_sipa(address(pool), address(feeStore)), USDC, AMOUNT_6DEC, address(sm));

    assertEq(BOLD.balanceOf(relayer), fee + subsidy);
    assertEq(BOLD.balanceOf(address(sm)), 0);
    assertEq(USDC.balanceOf(relayer), 0);
  }

  function test_GivenSwapOutputBelowFee_WhenDeposited_ThenReverts() external {
    // 0.2 USDC swaps to ~0.2 BOLD, below the 0.25 BOLD fee.
    SIPA sipa = _sipa(address(pool), address(feeStore));
    deal(address(USDC), address(sipa), 2e5);

    vm.expectPartialRevert(Errors.Pool__DepositBelowFee.selector);
    sipa.sweep(address(USDC), relayer, address(zeroSubsidy));
  }

  function test_GivenTokenOutsideRoute_WhenDeposited_ThenReverts() external {
    SIPA sipa = _sipa(address(pool), address(feeStore));
    TestERC20 other = new TestERC20("Other", "OTH", address(this));
    other.mint(address(sipa), AMOUNT_6DEC);

    vm.expectRevert(abi.encodeWithSelector(Errors.Pool__NoPortalForToken.selector, address(other)));
    sipa.sweep(address(other), relayer, address(zeroSubsidy));
  }

  function test_GivenNonMainnetChain_WhenUsdcDeposited_ThenReverts() external {
    SIPA sipa = _sipa(address(pool), address(feeStore));
    deal(address(USDC), address(sipa), AMOUNT_6DEC);
    vm.chainId(31_337);

    vm.expectRevert(abi.encodeWithSelector(Errors.Pool__NoPortalForToken.selector, address(USDC)));
    sipa.sweep(address(USDC), relayer, address(zeroSubsidy));
  }

  function test_GivenPortalForUsdc_WhenDeposited_ThenDirectPathWins() external {
    OxidePortal usdcPortal = _buildPortal(address(USDC));
    vm.startPrank(OWNER);
    pool.registerPortal(ITippedPortal(address(usdcPortal)));
    usdcPortal.initialize(L2_PORTAL);
    vm.stopPrank();
    ZeroFeeStore zeroFee = new ZeroFeeStore();
    uint256 curveUsdcBefore = USDC.balanceOf(address(pool.BOLD_USDC_POOL()));

    _sweep(_sipa(address(pool), address(zeroFee)), USDC, AMOUNT_6DEC, address(zeroSubsidy));

    assertEq(USDC.balanceOf(address(usdcPortal)), AMOUNT_6DEC);
    assertEq(USDC.balanceOf(address(pool.BOLD_USDC_POOL())), curveUsdcBefore);
    assertEq(BOLD.balanceOf(address(boldPortal)), 0);
  }

  function test_GivenNoBoldPortal_WhenUsdcDeposited_ThenReverts() external {
    Pool freshPool = new Pool(IRollup(address(rollup)), OWNER, address(accountRegistry));
    SIPA sipa = _sipa(address(freshPool), address(feeStore));
    deal(address(USDC), address(sipa), AMOUNT_6DEC);

    vm.expectRevert(abi.encodeWithSelector(Errors.Pool__NoPortalForToken.selector, address(BOLD)));
    sipa.sweep(address(USDC), relayer, address(zeroSubsidy));
  }

  function test_HardcodedCoinIndicesMatchMainnetPools() external view {
    assertEq(pool.BOLD_USDC_POOL().coins(0), address(BOLD));
    assertEq(pool.BOLD_USDC_POOL().coins(1), address(USDC));
    assertEq(pool.THREE_POOL().coins(1), address(USDC));
    assertEq(pool.THREE_POOL().coins(2), address(USDT));
  }

  /// @dev A registry-deployed SIPA — the only depositor the Pool admits — bound to `_pool` and `_feeStore`.
  function _sipa(address _pool, address _feeStore) internal returns (SIPA) {
    return SIPA(
      accountRegistry.deploySIPAContract(
        keccak256(abi.encode("sipa", sipaNonce++)), makeAddr("recovery"), ROLLUP_VERSION, _pool, _feeStore, true
      )
    );
  }

  function _sweep(SIPA _sipaContract, IERC20 _token, uint256 _amount, address _subsidyManager) internal {
    deal(address(_token), address(_sipaContract), _amount);
    _sipaContract.sweep(address(_token), relayer, _subsidyManager);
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
      GLOBAL_LIMIT,
      // Zero FPC funder: skimming disabled, pre-existing test semantics unchanged.
      address(0)
    );
  }
}
