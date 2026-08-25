// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {DepositFeeStore} from "@periphery/DepositFeeStore.sol";
import {DepositSIPA} from "@periphery/DepositSIPA.sol";
import {Pool, DAI, USDC, USDT} from "@periphery/Pool.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {OxidePortal} from "@core/OxidePortal.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {IRegistry} from "@aztec/governance/interfaces/IRegistry.sol";
import {IVerifier} from "@aztec/core/interfaces/IVerifier.sol";
import {TestERC20} from "@aztec/mock/TestERC20.sol";

import {MainnetForkFixture} from "@test/fork/MainnetForkFixture.sol";
import {ZeroFeeStore} from "@test/periphery/Pool.deposit.t.sol";
import {Errors} from "@periphery/Errors.sol";

/// @notice Swap path of `Pool.relayedDeposit` on a mainnet fork: USDC/USDT without a Portal of their own are
///         swapped into DAI in a single hop through the real Curve 3pool the Pool hardcodes, then the
///         fee/deposit flow runs denominated in DAI. Pinned to `FORK_BLOCK` so liquidity is stable; state
///         is seeded from the vendored fixture (see `MainnetForkFixture`).
contract PoolDepositSwapForkTest is MainnetForkFixture {
  using SafeERC20 for IERC20;

  uint256 internal constant AMOUNT_6DEC = 2500e6;

  address internal relayer = makeAddr("relayer");

  /// @dev Bumped per SIPA so each one gets a distinct recovery address, hence a distinct clone address.
  uint256 internal sipaNonce;
  /// @dev The deposit recipient every SIPA here commits to; fixed so `_sweep` can rebuild the intent data.
  bytes32 internal constant RECIPIENT = keccak256("swap-recipient");

  OxidePortal internal daiPortal;
  DepositFeeStore internal feeStore;
  uint256 internal fee;

  function setUp() public override {
    _selectMainnetFork();
    super.setUp();

    // The base fixture's pool already holds its single test-token Portal, so this suite runs its own Pool with
    // a DAI Portal registered as the one Portal it serves.
    pool = new Pool(IRollup(address(rollup)), OWNER, address(accountRegistry));
    daiPortal = _buildPortal(address(DAI));
    vm.startPrank(OWNER);
    pool.registerPortal(ITippedPortal(address(daiPortal)));
    daiPortal.initialize(L2_PORTAL);
    vm.stopPrank();

    feeStore = new DepositFeeStore();
    fee = feeStore.depositFee(DAI);
  }

  function test_GivenUsdc_WhenDeposited_ThenSwappedAmountMinusFeeForwarded() external {
    uint256 threePoolUsdcBefore = USDC.balanceOf(address(pool.THREE_POOL()));

    _sweep(_sipa(address(pool), address(feeStore)), USDC, AMOUNT_6DEC);
    uint256 forwardedAmount = DAI.balanceOf(address(daiPortal));

    // Near-parity execution through the real liquidity.
    assertGt(forwardedAmount + fee, 2450e18);
    assertLt(forwardedAmount + fee, 2550e18);
    // Fee lands on the relayer in DAI; the sent token goes to the 3pool, none of the route sticks to the Pool.
    assertEq(DAI.balanceOf(relayer), fee);
    assertEq(USDC.balanceOf(relayer), 0);
    assertEq(USDC.balanceOf(address(pool.THREE_POOL())) - threePoolUsdcBefore, AMOUNT_6DEC);
    assertEq(USDC.balanceOf(address(pool)), 0);
    assertEq(DAI.balanceOf(address(pool)), 0);
  }

  function test_GivenUsdt_WhenDeposited_ThenRoutesThroughThreePool() external {
    _sweep(_sipa(address(pool), address(feeStore)), USDT, AMOUNT_6DEC);
    uint256 forwardedAmount = DAI.balanceOf(address(daiPortal));

    assertGt(forwardedAmount + fee, 2450e18);
    assertLt(forwardedAmount + fee, 2550e18);
    assertEq(DAI.balanceOf(relayer), fee);
    // No residue on the Pool in either token of the route.
    assertEq(USDT.balanceOf(address(pool)), 0);
    assertEq(DAI.balanceOf(address(pool)), 0);
  }

  function test_GivenDonatedDai_WhenUsdtDeposited_ThenDonationIsNotForwarded() external {
    // The swap output is read as a DAI balance delta, so a donation must stay on the Pool instead of riding along.
    uint256 donation = 1_000_000e18;
    deal(address(DAI), address(pool), donation);

    _sweep(_sipa(address(pool), address(feeStore)), USDT, AMOUNT_6DEC);
    uint256 forwardedAmount = DAI.balanceOf(address(daiPortal));

    assertGt(forwardedAmount + fee, 2450e18);
    assertLt(forwardedAmount + fee, 2550e18);
    assertEq(DAI.balanceOf(address(pool)), donation);
  }

  function test_GivenSwapOutputBelowFee_WhenDeposited_ThenReverts() external {
    // 0.2 USDC swaps to ~0.2 DAI, below the 0.25 DAI fee.
    DepositSIPA sipa = _sipa(address(pool), address(feeStore));
    deal(address(USDC), address(sipa), 2e5);

    vm.expectPartialRevert(Errors.Pool__DepositBelowFee.selector);
    sipa.sweep(address(USDC), relayer, _depositIntent(), "");
  }

  function test_GivenTokenOutsideRoute_WhenDeposited_ThenReverts() external {
    DepositSIPA sipa = _sipa(address(pool), address(feeStore));
    TestERC20 other = new TestERC20("Other", "OTH", address(this));
    other.mint(address(sipa), AMOUNT_6DEC);

    vm.expectRevert(abi.encodeWithSelector(Errors.Pool__NoPortalForToken.selector, address(other)));
    sipa.sweep(address(other), relayer, _depositIntent(), "");
  }

  function test_GivenNonMainnetChain_WhenUsdcDeposited_ThenReverts() external {
    DepositSIPA sipa = _sipa(address(pool), address(feeStore));
    deal(address(USDC), address(sipa), AMOUNT_6DEC);
    vm.chainId(31_337);

    vm.expectRevert(abi.encodeWithSelector(Errors.Pool__NoPortalForToken.selector, address(USDC)));
    sipa.sweep(address(USDC), relayer, _depositIntent(), "");
  }

  function test_GivenPortalForUsdc_WhenDeposited_ThenDirectPathWins() external {
    Pool usdcPool = new Pool(IRollup(address(rollup)), OWNER, address(accountRegistry));
    OxidePortal usdcPortal = _buildPortalFor(address(usdcPool), address(USDC));
    vm.startPrank(OWNER);
    usdcPool.registerPortal(ITippedPortal(address(usdcPortal)));
    usdcPortal.initialize(L2_PORTAL);
    vm.stopPrank();
    ZeroFeeStore zeroFee = new ZeroFeeStore();
    uint256 threePoolUsdcBefore = USDC.balanceOf(address(usdcPool.THREE_POOL()));

    _sweep(_sipa(address(usdcPool), address(zeroFee)), USDC, AMOUNT_6DEC);

    assertEq(USDC.balanceOf(address(usdcPortal)), AMOUNT_6DEC);
    assertEq(USDC.balanceOf(address(usdcPool.THREE_POOL())), threePoolUsdcBefore);
    assertEq(DAI.balanceOf(address(daiPortal)), 0);
  }

  function test_GivenNonDaiPortal_WhenUsdcDeposited_ThenReverts() external {
    // The swap route only exists for a Pool whose single Portal escrows DAI; behind a non-DAI Portal a USDC
    // deposit has no route.
    Pool otherPool = new Pool(IRollup(address(rollup)), OWNER, address(accountRegistry));
    OxidePortal otherPortal = _buildPortalFor(address(otherPool), address(new TestERC20("Other", "OTH", OWNER)));
    vm.startPrank(OWNER);
    otherPool.registerPortal(ITippedPortal(address(otherPortal)));
    otherPortal.initialize(L2_PORTAL);
    vm.stopPrank();
    DepositSIPA sipa = _sipa(address(otherPool), address(feeStore));
    deal(address(USDC), address(sipa), AMOUNT_6DEC);

    vm.expectRevert(abi.encodeWithSelector(Errors.Pool__NoPortalForToken.selector, address(USDC)));
    sipa.sweep(address(USDC), relayer, _depositIntent(), "");
  }

  function test_GivenUnregisteredPool_WhenDeposited_ThenReverts() external {
    Pool freshPool = new Pool(IRollup(address(rollup)), OWNER, address(accountRegistry));
    DepositSIPA sipa = _sipa(address(freshPool), address(feeStore));
    deal(address(USDC), address(sipa), AMOUNT_6DEC);

    vm.expectRevert(Errors.Pool__PortalNotRegistered.selector);
    sipa.sweep(address(USDC), relayer, _depositIntent(), "");
  }

  function test_HardcodedCoinIndicesMatchMainnetPools() external view {
    assertEq(pool.THREE_POOL().coins(0), address(DAI));
    assertEq(pool.THREE_POOL().coins(1), address(USDC));
    assertEq(pool.THREE_POOL().coins(2), address(USDT));
  }

  /// @dev A deposit intent commits to its recipient: intentData is the recipient commitment, intentHash its keccak.
  function _depositIntent() internal pure returns (bytes memory) {
    return abi.encode(RECIPIENT);
  }

  /// @dev A factory-deployed deposit SIPA — the only depositor the Pool admits — bound to `_pool` and `_feeStore`.
  /// A
  ///      per-SIPA recovery address keeps clone addresses distinct across calls.
  function _sipa(address _pool, address _feeStore) internal returns (DepositSIPA) {
    return DepositSIPA(
      sipaFactory.deploySIPA(
        sipaFactory.depositSIPAImplementation(),
        keccak256(_depositIntent()),
        makeAddr(string.concat("recovery", vm.toString(sipaNonce++))),
        ROLLUP_VERSION,
        _pool,
        _feeStore,
        true
      )
    );
  }

  function _sweep(DepositSIPA _sipaContract, IERC20 _token, uint256 _amount) internal {
    deal(address(_token), address(_sipaContract), _amount);
    _sipaContract.sweep(address(_token), relayer, _depositIntent(), "");
  }

  function _buildPortal(address _underlying) internal returns (OxidePortal) {
    return _buildPortalFor(address(pool), _underlying);
  }

  function _buildPortalFor(address _pool, address _underlying) internal returns (OxidePortal) {
    return new OxidePortal(
      OWNER,
      _pool,
      OxidePortal.FpcFunding({funder: FPC_FUNDER, cut: fpcFundingCut}),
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
