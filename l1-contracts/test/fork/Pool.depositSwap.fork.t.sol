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

contract PoolDepositSwapForkTest is MainnetForkFixture {
  using SafeERC20 for IERC20;

  uint256 internal constant AMOUNT_6DEC = 2500e6;
  uint256 internal constant AMOUNT_18DEC = 2500e18;

  address internal relayer = makeAddr("relayer");

  uint256 internal sipaNonce;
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

    assertGt(forwardedAmount + fee, 2450e18);
    assertLt(forwardedAmount + fee, 2550e18);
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
    assertEq(USDT.balanceOf(address(pool)), 0);
    assertEq(DAI.balanceOf(address(pool)), 0);
  }

  function test_GivenDonatedDai_WhenUsdtDeposited_ThenDonationIsNotForwarded() external {
    uint256 donation = 1_000_000e18;
    deal(address(DAI), address(pool), donation);

    _sweep(_sipa(), USDT, AMOUNT_6DEC);
    uint256 forwardedAmount = DAI.balanceOf(address(daiPortal));

    assertGt(forwardedAmount + fee, 2450e18);
    assertLt(forwardedAmount + fee, 2550e18);
    assertEq(DAI.balanceOf(address(pool)), donation);
  }

  function test_GivenUsdc_WhenDeposited_ThenTheSwapRoutePricesItself() external {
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

  function test_GivenTheStableRoutes_ThenTheCeilingGapCarriesTheThreePoolHop() external {
    vm.fee(4e8);
    vm.txGasPrice(4e8);
    MockV3Aggregator aggregator = new MockV3Aggregator(8, 2500e8);
    DepositSubsidyManager sm = new DepositSubsidyManager(OWNER, address(daiPortal), aggregator, sipaFactory);
    vm.prank(OWNER);
    sm.setDepositConfig(uint128(fee), type(uint128).max, uint128(fee));
    deal(address(DAI), address(sm), 100e18);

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

  function _steadyStatePricedGas(DepositSubsidyManager _sm, IERC20 _token, uint256 _amount) internal returns (uint256) {
    _sweepForSubsidy(_sipa(), _token, _amount, address(_sm));
    return _sweepForSubsidy(_sipa(), _token, _amount, address(_sm)) / 1e12;
  }

  function test_GivenSwapOutputBelowMinOut_WhenDeposited_ThenReverts() external {
    address attacker = makeAddr("attacker");
    uint256 frontRun = 60_000_000e6;
    deal(address(USDC), attacker, frontRun);
    vm.startPrank(attacker);
    USDC.forceApprove(address(pool.THREE_POOL()), frontRun);
    pool.THREE_POOL().exchange(1, 0, frontRun, 0);
    vm.stopPrank();
    assertLt(DAI.balanceOf(attacker), (frontRun * 1e12 * 9900) / 10_000);

    DepositSIPA sipa = _sipa();
    deal(address(USDC), address(sipa), AMOUNT_6DEC);
    vm.expectRevert("Exchange resulted in fewer coins than expected");
    sipa.sweep(address(USDC), relayer, _depositIntent(), "");
  }

  function test_GivenSwapOutputBelowFee_WhenDeposited_ThenReverts() external {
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

    DepositSIPA sixDecImplementation = new DepositSIPA(IDepositPool(address(pool)), 25e4);
    _sweep(_sipaOf(address(sixDecImplementation)), USDC, AMOUNT_6DEC);

    assertEq(USDC.balanceOf(address(usdcPortal)), AMOUNT_6DEC - 25e4);
    assertEq(USDC.balanceOf(address(pool.THREE_POOL())), threePoolUsdcBefore);
    assertEq(DAI.balanceOf(address(daiPortal)), 0);
  }

  function test_GivenNoDaiPortal_WhenUsdcDeposited_ThenReverts() external {
    Pool freshPool = new Pool(IRollup(address(rollup)), OWNER, address(nameRegistry));
    DepositSIPA freshImplementation = new DepositSIPA(IDepositPool(address(freshPool)), DEPOSIT_FEE);
    DepositSIPA sipa = _sipaOf(address(freshImplementation));
    deal(address(USDC), address(sipa), AMOUNT_6DEC);

    vm.expectRevert(abi.encodeWithSelector(Errors.Pool__NoPortalForToken.selector, address(DAI)));
    sipa.sweep(address(USDC), relayer, _depositIntent(), "");
  }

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

  function _depositIntent() internal pure returns (bytes memory) {
    return abi.encode(RECIPIENT);
  }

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
