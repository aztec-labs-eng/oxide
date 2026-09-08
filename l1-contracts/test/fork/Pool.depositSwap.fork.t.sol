// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {DepositSIPA, DEPOSIT_FEE} from "@periphery/DepositSIPA.sol";
import {SIPAFactory} from "@periphery/SIPAFactory.sol";
import {RegistrationSIPA} from "@periphery/RegistrationSIPA.sol";
import {IDepositPool} from "@periphery/interfaces/IDepositPool.sol";
import {Pool, DAI, USDC, USDT} from "@periphery/Pool.sol";
import {DepositSubsidyManager} from "@periphery/DepositSubsidyManager.sol";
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
import {ISIPA} from "@periphery/interfaces/ISIPA.sol";
import {Errors} from "@periphery/Errors.sol";

/// @notice Swap path of `Pool.relayedDeposit` on a mainnet fork: USDC/USDT without a Portal of their own are
///         swapped into DAI in a single hop through the real Curve 3pool the Pool hardcodes, then the
///         fee/subsidy/deposit flow runs denominated in DAI. Pinned to `FORK_BLOCK` so liquidity is stable; state
///         is seeded from the vendored fixture (see `MainnetForkFixture`).
contract PoolDepositSwapForkTest is MainnetForkFixture {
  using SafeERC20 for IERC20;

  uint256 internal constant AMOUNT_6DEC = 2500e6;
  uint256 internal constant AMOUNT_18DEC = 2500e18;

  address internal relayer = makeAddr("relayer");

  /// @dev Bumped per SIPA so each one gets a distinct recovery address, hence a distinct clone address.
  uint256 internal sipaNonce;
  /// @dev The deposit recipient every SIPA here commits to; fixed so `_sweep` can rebuild the intent data.
  bytes32 internal constant RECIPIENT = keccak256("swap-recipient");

  OxidePortal internal daiPortal;
  uint256 internal fee;

  function setUp() public override {
    _selectMainnetFork();
    super.setUp();

    daiPortal = _buildPortal(address(DAI));
    vm.startPrank(OWNER);
    pool.registerPortal(ITippedPortal(address(daiPortal)));
    daiPortal.initialize(L2_PORTAL);
    vm.stopPrank();

    fee = DEPOSIT_FEE;
  }

  function test_GivenUsdc_WhenDeposited_ThenSwappedAmountMinusFeeForwarded() external {
    uint256 threePoolUsdcBefore = USDC.balanceOf(address(pool.THREE_POOL()));

    _sweep(_sipa(), USDC, AMOUNT_6DEC);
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
    _sweep(_sipa(), USDT, AMOUNT_6DEC);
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

    _sweep(_sipa(), USDT, AMOUNT_6DEC);
    uint256 forwardedAmount = DAI.balanceOf(address(daiPortal));

    assertGt(forwardedAmount + fee, 2450e18);
    assertLt(forwardedAmount + fee, 2550e18);
    assertEq(DAI.balanceOf(address(pool)), donation);
  }

  function test_GivenUsdc_WhenDeposited_ThenTheSwapRoutePricesItself() external {
    // The 3pool hop runs inside the Pool's own frame, so a USDC sweep meters dearer than a direct DAI one and draws
    // a larger subsidy for it. Only the ceiling is keyed on the token; what the hop is worth, the meter finds.
    vm.fee(4e8);
    vm.txGasPrice(4e8);
    MockV3Aggregator aggregator = new MockV3Aggregator(8, 2500e8);
    DepositSubsidyManager sm = new DepositSubsidyManager(OWNER, address(daiPortal), aggregator, sipaFactory);
    vm.prank(OWNER);
    sm.setDepositConfig(uint128(fee), type(uint128).max, uint128(fee));
    deal(address(DAI), address(sm), 100e18);

    uint256 direct = _sweepForSubsidy(_sipa(), DAI, AMOUNT_18DEC, address(sm));
    uint256 viaUsdc = _sweepForSubsidy(_sipa(), USDC, AMOUNT_6DEC, address(sm));

    assertGt(direct, 0, "a direct sweep must draw a subsidy to compare against");
    assertGt(viaUsdc, direct, "the swap route must draw more than the direct route");
    assertEq(DAI.balanceOf(relayer), 2 * fee + direct + viaUsdc);
    assertEq(USDC.balanceOf(relayer), 0);
  }

  /// @dev What the stable ceilings are made of. `SWEEP_GAS_DEPOSIT_USDC_CEILING` is the plain deposit ceiling plus
  ///      the 3pool hop, so the gap between them has to cover the hop against the real pool. Measured in the steady
  ///      state, every route slot already warm; a cold first hop costs about twice this, and the ceilings are sized
  ///      on that cold figure so a standalone stable sweep is paid for the hop it really took.
  function test_GivenTheStableRoutes_ThenTheCeilingGapCarriesTheThreePoolHop() external {
    vm.fee(4e8);
    vm.txGasPrice(4e8);
    MockV3Aggregator aggregator = new MockV3Aggregator(8, 2500e8);
    DepositSubsidyManager sm = new DepositSubsidyManager(OWNER, address(daiPortal), aggregator, sipaFactory);
    vm.prank(OWNER);
    sm.setDepositConfig(uint128(fee), type(uint128).max, uint128(fee));
    deal(address(DAI), address(sm), 100e18);

    // The rate is a round 1e12 per unit of priced gas here, and the profit target cancels the fee, so a subsidy
    // divides straight back into the gas it was priced on.
    uint256 dai = _steadyStatePricedGas(sm, DAI, AMOUNT_18DEC);
    uint256 usdc = _steadyStatePricedGas(sm, USDC, AMOUNT_6DEC);
    uint256 usdt = _steadyStatePricedGas(sm, USDT, AMOUNT_6DEC);

    assertLe(
      usdc - dai,
      sm.SWEEP_GAS_DEPOSIT_USDC_CEILING() - sm.SWEEP_GAS_DEPOSIT_CEILING(),
      "the USDC ceiling no longer carries the 3pool hop: a stable sweep is clipped where a DAI one is not"
    );
    assertLe(
      usdt - dai,
      sm.SWEEP_GAS_DEPOSIT_USDT_CEILING() - sm.SWEEP_GAS_DEPOSIT_CEILING(),
      "the USDT ceiling no longer carries the 3pool hop: a stable sweep is clipped where a DAI one is not"
    );
  }

  /// @dev The gas a sweep of `_token` is priced on once its route is warm; the first sweep pays for the cold slots.
  function _steadyStatePricedGas(DepositSubsidyManager _sm, IERC20 _token, uint256 _amount) internal returns (uint256) {
    _sweepForSubsidy(_sipa(), _token, _amount, address(_sm));
    return _sweepForSubsidy(_sipa(), _token, _amount, address(_sm)) / 1e12;
  }

  /// @dev A sandwich (or a depeg) that prices the deposit below the minOut reverts the sweep instead of forwarding a
  ///      shaved amount: here an attacker drains the 3pool's DAI side first. A cap-size deposit at the normal price
  ///      is unaffected (see the parity tests above).
  function test_GivenSwapOutputBelowMinOut_WhenDeposited_ThenReverts() external {
    address attacker = makeAddr("attacker");
    uint256 frontRun = 60_000_000e6;
    deal(address(USDC), attacker, frontRun);
    vm.startPrank(attacker);
    USDC.forceApprove(address(pool.THREE_POOL()), frontRun);
    pool.THREE_POOL().exchange(1, 0, frontRun, 0);
    vm.stopPrank();
    // The manipulated pool now pays less than 99 DAI per 100 USDC.
    assertLt(DAI.balanceOf(attacker), (frontRun * 1e12 * 9900) / 10_000);

    DepositSIPA sipa = _sipa();
    deal(address(USDC), address(sipa), AMOUNT_6DEC);
    vm.expectRevert("Exchange resulted in fewer coins than expected");
    sipa.sweep(address(USDC), relayer, _depositIntent(), "");
  }

  function test_GivenSwapOutputBelowFee_WhenDeposited_ThenReverts() external {
    // 0.2 USDC swaps to ~0.2 DAI, below the 0.25 DAI fee.
    DepositSIPA sipa = _sipa();
    deal(address(USDC), address(sipa), 2e5);

    vm.expectPartialRevert(Errors.Pool__DepositBelowFee.selector);
    sipa.sweep(address(USDC), relayer, _depositIntent(), "");
  }

  function test_GivenTokenOutsideRoute_WhenDeposited_ThenReverts() external {
    DepositSIPA sipa = _sipa();
    TestERC20 other = new TestERC20("Other", "OTH", address(this));
    other.mint(address(sipa), AMOUNT_6DEC);

    vm.expectRevert(abi.encodeWithSelector(Errors.Pool__NoPortalForToken.selector, address(other)));
    sipa.sweep(address(other), relayer, _depositIntent(), "");
  }

  function test_GivenNonMainnetChain_WhenUsdcDeposited_ThenReverts() external {
    DepositSIPA sipa = _sipa();
    deal(address(USDC), address(sipa), AMOUNT_6DEC);
    vm.chainId(31_337);

    vm.expectRevert(abi.encodeWithSelector(Errors.Pool__NoPortalForToken.selector, address(USDC)));
    sipa.sweep(address(USDC), relayer, _depositIntent(), "");
  }

  function test_GivenPortalForUsdc_WhenDeposited_ThenDirectPathWins() external {
    OxidePortal usdcPortal = _buildPortal(address(USDC));
    vm.startPrank(OWNER);
    pool.registerPortal(ITippedPortal(address(usdcPortal)));
    usdcPortal.initialize(L2_PORTAL);
    vm.stopPrank();
    uint256 threePoolUsdcBefore = USDC.balanceOf(address(pool.THREE_POOL()));

    // An implementation pins one fee whatever token it sweeps, and the canonical one is denominated in the
    // 18-decimal portal token. A direct 6-decimal deposit is therefore swept by an implementation whose fee is
    // sized in those decimals. The Pool takes the fee from its caller rather than gating on the factory, so this
    // one settles without a blessing — the pool's pointer already belongs to the canonical implementation.
    DepositSIPA sixDecImplementation = new DepositSIPA(IDepositPool(address(pool)), 25e4);
    _sweep(_sipaOf(address(sixDecImplementation)), USDC, AMOUNT_6DEC);

    assertEq(USDC.balanceOf(address(usdcPortal)), AMOUNT_6DEC - 25e4);
    assertEq(USDC.balanceOf(address(pool.THREE_POOL())), threePoolUsdcBefore);
    assertEq(DAI.balanceOf(address(daiPortal)), 0);
  }

  function test_GivenNoDaiPortal_WhenUsdcDeposited_ThenReverts() external {
    // An implementation carrying a pool with no DAI portal registered.
    Pool freshPool = new Pool(IRollup(address(rollup)), OWNER, address(nameRegistry));
    DepositSIPA freshImplementation = new DepositSIPA(IDepositPool(address(freshPool)), DEPOSIT_FEE);
    DepositSIPA sipa = _sipaOf(address(freshImplementation));
    deal(address(USDC), address(sipa), AMOUNT_6DEC);

    vm.expectRevert(abi.encodeWithSelector(Errors.Pool__NoPortalForToken.selector, address(DAI)));
    sipa.sweep(address(USDC), relayer, _depositIntent(), "");
  }

  /// @dev The residual question on the swap route, and the Pool has no caller gate: a Pool holding donated DAI must
  ///      not let an arbitrary caller reach it. The swap output is read as a balance delta, so what leaves is bounded
  ///      by what this caller's own USDC just became, and the fee is a constant the Pool's own store sets.
  function test_GivenADonatedBalance_ThenAnUngatedCallerCannotReachIt() external {
    uint256 donation = 1_000_000e18;
    deal(address(DAI), address(pool), donation);

    address caller = makeAddr("ungatedCaller");
    deal(address(USDC), caller, AMOUNT_6DEC);

    vm.startPrank(caller);
    USDC.approve(address(pool), AMOUNT_6DEC);
    pool.relayedDeposit(address(USDC), caller, AMOUNT_6DEC, RECIPIENT, fee);
    vm.stopPrank();

    assertEq(DAI.balanceOf(address(pool)), donation, "the donation must be untouched");
    assertEq(DAI.balanceOf(caller), fee, "the caller gets the fee it named itself relayer for and nothing else");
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

  /// @dev A factory-deployed deposit SIPA — the only depositor the Pool admits. A per-SIPA recovery address keeps
  ///      clone addresses distinct across calls.
  function _sipa() internal returns (DepositSIPA) {
    return _sipaOf(address(depositSIPAImplementation));
  }

  function _sipaOf(address _implementation) internal returns (DepositSIPA) {
    return DepositSIPA(
      sipaFactory.deploySIPA(
        _implementation,
        keccak256(_depositIntent()),
        makeAddr(string.concat("recovery", vm.toString(sipaNonce++))),
        ROLLUP_VERSION,
        true
      )
    );
  }

  function _sweep(DepositSIPA _sipaContract, IERC20 _token, uint256 _amount) internal {
    deal(address(_token), address(_sipaContract), _amount);
    _sipaContract.sweep(address(_token), relayer, _depositIntent(), "");
  }

  /// @dev The subsidised route: the manager drives the sweep, so the sweep earns the subsidy its intent quotes.
  function _sweepForSubsidy(DepositSIPA _sipaContract, IERC20 _token, uint256 _amount, address _subsidyManager)
    internal
    returns (uint256)
  {
    deal(address(_token), address(_sipaContract), _amount);
    return DepositSubsidyManager(_subsidyManager)
      .sweepForSubsidy(ISIPA(address(_sipaContract)), address(_token), relayer, _depositIntent(), "");
  }

  function _buildPortal(address _underlying) internal returns (OxidePortal) {
    return new OxidePortal(
      OWNER,
      address(pool),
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
