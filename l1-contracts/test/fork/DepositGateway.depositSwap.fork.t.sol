// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {DepositFeeStore} from "@periphery/DepositFeeStore.sol";
import {DepositSIPA} from "@periphery/DepositSIPA.sol";
import {Pool} from "@periphery/Pool.sol";
import {DepositGateway} from "@periphery/DepositGateway.sol";
import {Curve3PoolSwapAdapter} from "@periphery/Curve3PoolSwapAdapter.sol";
import {DepositSubsidyManager} from "@periphery/DepositSubsidyManager.sol";
import {IDepositSubsidyManager} from "@periphery/interfaces/IDepositSubsidyManager.sol";
import {IDepositSwapAdapter} from "@periphery/interfaces/IDepositSwapAdapter.sol";
import {ICurve3Pool} from "@periphery/interfaces/ICurve3Pool.sol";
import {DAI, USDC, USDT} from "@periphery/DepositTokens.sol";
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
import {ZeroFeeStore} from "@test/periphery/DepositGateway.deposit.t.sol";
import {Errors} from "@periphery/Errors.sol";

/// @dev Quotes nothing so swap tests against a Portal the base subsidy manager is not pinned to stay independent
///      of subsidy configuration.
contract ZeroSubsidyManager is IDepositSubsidyManager {
  function depositSubsidy(address, IERC20, uint256) external pure returns (uint256) {
    return 0;
  }

  function release(IERC20, uint256, address) external {}
}

/// @notice Swap path of `DepositGateway.relayedDeposit` on a mainnet fork: USDC/USDT without a Portal of their own are
///         swapped into DAI in a single hop through the real Curve 3pool the Gateway hardcodes, then the
///         fee/subsidy/deposit flow runs denominated in DAI. Pinned to `FORK_BLOCK` so liquidity is stable; state
///         is seeded from the vendored fixture (see `MainnetForkFixture`).
contract DepositGatewayDepositSwapForkTest is MainnetForkFixture {
  using SafeERC20 for IERC20;

  uint256 internal constant AMOUNT_6DEC = 2500e6;
  ICurve3Pool internal constant THREE_POOL = ICurve3Pool(0xbEbc44782C7dB0a1A60Cb6fe97d0b483032FF1C7);

  address internal relayer = makeAddr("relayer");

  /// @dev Bumped per SIPA so each one gets a distinct recovery address, hence a distinct clone address.
  uint256 internal sipaNonce;
  /// @dev The deposit recipient every SIPA here commits to; fixed so `_sweep` can rebuild the intent data.
  bytes32 internal constant RECIPIENT = keccak256("swap-recipient");

  OxidePortal internal daiPortal;
  ZeroSubsidyManager internal zeroSubsidy;
  DepositFeeStore internal feeStore;
  uint256 internal fee;

  function setUp() public override {
    _selectMainnetFork();
    super.setUp();

    pool = new Pool(IRollup(address(rollup)), DAI, OWNER);
    daiPortal = _buildPortal(address(DAI));
    vm.startPrank(OWNER);
    pool.bindPortal(ITippedPortal(address(daiPortal)));
    daiPortal.initialize(L2_PORTAL);
    vm.stopPrank();
    depositGateway = _daiGateway(daiPortal);

    zeroSubsidy = new ZeroSubsidyManager();
    feeStore = new DepositFeeStore();
    fee = feeStore.depositFee(DAI);
  }

  function test_GivenUsdc_WhenDeposited_ThenSwappedAmountMinusFeeForwarded() external {
    uint256 threePoolUsdcBefore = USDC.balanceOf(address(THREE_POOL));

    _sweep(_sipa(address(depositGateway), address(feeStore)), USDC, AMOUNT_6DEC, address(zeroSubsidy));
    uint256 forwardedAmount = DAI.balanceOf(address(daiPortal));

    // Near-parity execution through the real liquidity.
    assertGt(forwardedAmount + fee, 2450e18);
    assertLt(forwardedAmount + fee, 2550e18);
    // Fee lands on the relayer in DAI; the sent token goes to the 3pool, none of the route sticks to the Gateway.
    assertEq(DAI.balanceOf(relayer), fee);
    assertEq(USDC.balanceOf(relayer), 0);
    assertEq(USDC.balanceOf(address(THREE_POOL)) - threePoolUsdcBefore, AMOUNT_6DEC);
    assertEq(USDC.balanceOf(address(depositGateway)), 0);
    assertEq(DAI.balanceOf(address(depositGateway)), 0);
  }

  function test_GivenUsdt_WhenDeposited_ThenRoutesThroughThreePool() external {
    _sweep(_sipa(address(depositGateway), address(feeStore)), USDT, AMOUNT_6DEC, address(zeroSubsidy));
    uint256 forwardedAmount = DAI.balanceOf(address(daiPortal));

    assertGt(forwardedAmount + fee, 2450e18);
    assertLt(forwardedAmount + fee, 2550e18);
    assertEq(DAI.balanceOf(relayer), fee);
    // No residue on the Gateway in either token of the route.
    assertEq(USDT.balanceOf(address(depositGateway)), 0);
    assertEq(DAI.balanceOf(address(depositGateway)), 0);
  }

  function test_GivenDonatedDai_WhenUsdtDeposited_ThenDonationIsNotForwarded() external {
    // The adapter reads its DAI balance delta, so a donation must stay on the adapter instead of riding along.
    uint256 donation = 1_000_000e18;
    address adapter = address(depositGateway.$adapterForToken(address(USDT)));
    deal(address(DAI), adapter, donation);

    _sweep(_sipa(address(depositGateway), address(feeStore)), USDT, AMOUNT_6DEC, address(zeroSubsidy));
    uint256 forwardedAmount = DAI.balanceOf(address(daiPortal));

    assertGt(forwardedAmount + fee, 2450e18);
    assertLt(forwardedAmount + fee, 2550e18);
    assertEq(DAI.balanceOf(adapter), donation);
  }

  function test_GivenUsdc_WhenDeposited_ThenGasPricedSubsidyPaidInDai() external {
    // Same pricing setup as the direct-path gas test; USDC draws the manager's hardcoded swap-route gas.
    vm.fee(4e8);
    MockV3Aggregator aggregator = new MockV3Aggregator(8, 2500e8);
    DepositSubsidyManager sm = new DepositSubsidyManager(OWNER, depositGateway, aggregator);
    vm.prank(OWNER);
    sm.setDepositConfig(uint128(fee), type(uint128).max, uint128(fee));
    uint256 subsidy = 190_000 * 1e12;
    deal(address(DAI), address(sm), subsidy);

    _sweep(_sipa(address(depositGateway), address(feeStore)), USDC, AMOUNT_6DEC, address(sm));

    assertEq(DAI.balanceOf(relayer), fee + subsidy);
    assertEq(DAI.balanceOf(address(sm)), 0);
    assertEq(USDC.balanceOf(relayer), 0);
  }

  function test_GivenSwapOutputBelowFee_WhenDeposited_ThenReverts() external {
    // 0.2 USDC swaps to ~0.2 DAI, below the 0.25 DAI fee.
    DepositSIPA sipa = _sipa(address(depositGateway), address(feeStore));
    deal(address(USDC), address(sipa), 2e5);

    vm.expectPartialRevert(Errors.DepositGateway__DepositBelowFee.selector);
    sipa.sweep(address(USDC), relayer, address(zeroSubsidy), _depositIntent(), "");
  }

  function test_GivenTokenOutsideRoute_WhenDeposited_ThenReverts() external {
    DepositSIPA sipa = _sipa(address(depositGateway), address(feeStore));
    TestERC20 other = new TestERC20("Other", "OTH", address(this));
    other.mint(address(sipa), AMOUNT_6DEC);

    vm.expectRevert(abi.encodeWithSelector(Errors.DepositGateway__UnsupportedToken.selector, address(other)));
    sipa.sweep(address(other), relayer, address(zeroSubsidy), _depositIntent(), "");
  }

  function test_GivenGatewayWithoutRoute_WhenUsdcDeposited_ThenReverts() external {
    DepositGateway noRouteGateway =
      new DepositGateway(daiPortal, address(accountRegistry), new IDepositSwapAdapter[](0));
    DepositSIPA sipa = _sipa(address(noRouteGateway), address(feeStore));
    deal(address(USDC), address(sipa), AMOUNT_6DEC);

    vm.expectRevert(abi.encodeWithSelector(Errors.DepositGateway__UnsupportedToken.selector, address(USDC)));
    sipa.sweep(address(USDC), relayer, address(zeroSubsidy), _depositIntent(), "");
  }

  function test_GivenPortalForUsdc_WhenDeposited_ThenDirectPathWins() external {
    Pool usdcPool = new Pool(IRollup(address(rollup)), USDC, OWNER);
    OxidePortal usdcPortal = _buildPortalFor(address(usdcPool), address(USDC));
    vm.startPrank(OWNER);
    usdcPool.bindPortal(ITippedPortal(address(usdcPortal)));
    usdcPortal.initialize(L2_PORTAL);
    vm.stopPrank();
    DepositGateway usdcGateway = new DepositGateway(usdcPortal, address(accountRegistry), new IDepositSwapAdapter[](0));
    ZeroFeeStore zeroFee = new ZeroFeeStore();

    _sweep(_sipa(address(usdcGateway), address(zeroFee)), USDC, AMOUNT_6DEC, address(zeroSubsidy));

    assertEq(USDC.balanceOf(address(usdcPortal)), AMOUNT_6DEC);
    assertEq(DAI.balanceOf(address(daiPortal)), 0);
  }

  function test_GivenGateway_WhenConstructed_ThenPinsPortalTokenAndVersion() external view {
    assertEq(depositGateway.PORTAL(), address(daiPortal));
    assertEq(address(depositGateway.TOKEN()), address(DAI));
    assertEq(depositGateway.rollupVersion(), ROLLUP_VERSION);
  }

  function test_AdaptersUseMainnetCurveCoinIndices() external view {
    Curve3PoolSwapAdapter usdcAdapter = Curve3PoolSwapAdapter(address(depositGateway.$adapterForToken(address(USDC))));
    Curve3PoolSwapAdapter usdtAdapter = Curve3PoolSwapAdapter(address(depositGateway.$adapterForToken(address(USDT))));
    assertEq(usdcAdapter.POOL().coins(0), address(DAI));
    assertEq(usdcAdapter.POOL().coins(1), address(USDC));
    assertEq(usdtAdapter.POOL().coins(2), address(USDT));
  }

  function _daiGateway(OxidePortal _portal) internal returns (DepositGateway gateway) {
    IDepositSwapAdapter[] memory adapters = new IDepositSwapAdapter[](2);
    adapters[0] = new Curve3PoolSwapAdapter(USDC, DAI, THREE_POOL, 1, 0);
    adapters[1] = new Curve3PoolSwapAdapter(USDT, DAI, THREE_POOL, 2, 0);
    gateway = new DepositGateway(_portal, address(accountRegistry), adapters);
  }

  /// @dev A deposit intent commits to its recipient: intentData is the recipient commitment, intentHash its keccak.
  function _depositIntent() internal pure returns (bytes memory) {
    return abi.encode(RECIPIENT);
  }

  /// @dev A factory-deployed deposit SIPA bound to its gateway and fee store.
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

  function _sweep(DepositSIPA _sipaContract, IERC20 _token, uint256 _amount, address _subsidyManager) internal {
    deal(address(_token), address(_sipaContract), _amount);
    _sipaContract.sweep(address(_token), relayer, _subsidyManager, _depositIntent(), "");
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
