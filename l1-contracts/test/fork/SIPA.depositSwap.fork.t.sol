// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Vm} from "forge-std/Vm.sol";
import {DepositSIPA} from "@periphery/DepositSIPA.sol";
import {FeeLib} from "@periphery/FeeLib.sol";
import {DepositRouter} from "@periphery/DepositRouter.sol";
import {Curve3PoolDepositSwapHelper, DAI, USDC, USDT} from "@periphery/Curve3PoolDepositSwapHelper.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {OxidePortal} from "@core/OxidePortal.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {IRegistry} from "@aztec/governance/interfaces/IRegistry.sol";
import {IVerifier} from "@aztec/core/interfaces/IVerifier.sol";
import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {IDepositSubsidyManager} from "@periphery/interfaces/IDepositSubsidyManager.sol";

import {MainnetForkFixture} from "@test/fork/MainnetForkFixture.sol";
import {Errors} from "@periphery/Errors.sol";

contract RecordingDepositSubsidyManager is IDepositSubsidyManager {
  address public caller;
  IERC20 public sentToken;
  address public relayer;

  function depositSubsidy(IERC20) external pure override returns (uint256) {
    return 0;
  }

  function claimDepositSubsidy(IERC20 token, address receiver) external override returns (uint256) {
    caller = msg.sender;
    sentToken = token;
    relayer = receiver;
    return 0;
  }
}

/// @notice Swap path of `DepositRouter.relayedDeposit` on a mainnet fork: USDC/USDT without a Portal of their own are
///         swapped into DAI in a single hop through the real Curve 3pool the DepositRouter hardcodes, then the
///         fee/deposit flow runs denominated in DAI. Pinned to `FORK_BLOCK` so liquidity is stable; state
///         is seeded from the vendored fixture (see `MainnetForkFixture`).
contract SIPADepositSwapForkTest is MainnetForkFixture {
  uint256 internal constant AMOUNT_6DEC = 2500e6;

  address internal relayer = makeAddr("relayer");

  /// @dev Bumped per SIPA so each one gets a distinct recovery address, hence a distinct clone address.
  uint256 internal sipaNonce;
  /// @dev The deposit recipient every SIPA here commits to; fixed so `_sweep` can rebuild the intent data.
  bytes32 internal constant RECIPIENT = keccak256("swap-recipient");

  OxidePortal internal daiPortal;
  Curve3PoolDepositSwapHelper internal swapHelper;
  uint256 internal fee;

  function setUp() public override {
    _selectMainnetFork();
    super.setUp();

    // The base fixture's depositRouter already holds its single test-token Portal, so this suite runs its own
    // DepositRouter whose one Portal escrows DAI.
    swapHelper = new Curve3PoolDepositSwapHelper();
    (depositRouter, daiPortal) = _deployDepositRouterWithPortal(address(DAI), FeeLib.DEPOSIT_FEE);
    vm.prank(OWNER);
    daiPortal.initialize(L2_PORTAL);

    fee = FeeLib.DEPOSIT_FEE;
  }

  function test_GivenUsdc_WhenDeposited_ThenSwappedAmountMinusFeeForwarded() external {
    uint256 threePoolUsdcBefore = USDC.balanceOf(address(swapHelper.THREE_POOL()));

    _sweepWithHelper(_sipa(address(depositRouter)), USDC, AMOUNT_6DEC);
    uint256 forwardedAmount = DAI.balanceOf(address(daiPortal));

    // Near-parity execution through the real liquidity.
    assertGt(forwardedAmount + fee, 2450e18);
    assertLt(forwardedAmount + fee, 2550e18);
    // Fee lands on the relayer in DAI; the sent token goes to the 3pool, none of the route sticks to the DepositRouter.
    assertEq(DAI.balanceOf(relayer), fee);
    assertEq(USDC.balanceOf(relayer), 0);
    assertEq(USDC.balanceOf(address(swapHelper.THREE_POOL())) - threePoolUsdcBefore, AMOUNT_6DEC);
    assertEq(USDC.balanceOf(address(depositRouter)), 0);
    assertEq(DAI.balanceOf(address(depositRouter)), 0);
  }

  function test_GivenUsdt_WhenDeposited_ThenRoutesThroughThreePool() external {
    _sweepWithHelper(_sipa(address(depositRouter)), USDT, AMOUNT_6DEC);
    uint256 forwardedAmount = DAI.balanceOf(address(daiPortal));

    assertGt(forwardedAmount + fee, 2450e18);
    assertLt(forwardedAmount + fee, 2550e18);
    assertEq(DAI.balanceOf(relayer), fee);
    // No residue on the DepositRouter in either token of the route.
    assertEq(USDT.balanceOf(address(depositRouter)), 0);
    assertEq(DAI.balanceOf(address(depositRouter)), 0);
  }

  function test_GivenDonatedDai_WhenUsdtDeposited_ThenDonationIsNotForwarded() external {
    // The swap output is read as a DAI balance delta, so a donation must stay on the DepositRouter instead of riding
    // along.
    uint256 donation = 1_000_000e18;
    DepositSIPA sipa = _sipa(address(depositRouter));
    deal(address(DAI), address(sipa), donation);

    _sweepWithHelper(sipa, USDT, AMOUNT_6DEC);
    uint256 forwardedAmount = DAI.balanceOf(address(daiPortal));

    assertGt(forwardedAmount + fee, 2450e18);
    assertLt(forwardedAmount + fee, 2550e18);
    assertEq(DAI.balanceOf(address(sipa)), donation);
  }

  function test_GivenDonatedDaiToHelper_WhenUsdcDeposited_ThenDonationIsNotForwarded() external {
    uint256 donation = 1_000_000e18;
    deal(address(DAI), address(swapHelper), donation);

    _sweepWithHelper(_sipa(address(depositRouter)), USDC, AMOUNT_6DEC);

    assertEq(DAI.balanceOf(address(swapHelper)), donation);
  }

  function test_GivenSwapOutputBelowFee_WhenDeposited_ThenReverts() external {
    // 0.2 USDC swaps to ~0.2 DAI, below the 0.25 DAI fee.
    DepositSIPA sipa = _sipa(address(depositRouter));
    deal(address(USDC), address(sipa), 2e5);

    vm.expectPartialRevert(Errors.DepositRouter__DepositBelowFee.selector);
    sipa.sweepWithHelper(address(USDC), relayer, address(swapHelper), address(0), _depositIntent(), "");
  }

  function test_GivenTokenOutsideRoute_WhenDeposited_ThenReverts() external {
    DepositSIPA sipa = _sipa(address(depositRouter));
    TestERC20 other = new TestERC20("Other", "OTH", address(this));
    other.mint(address(sipa), AMOUNT_6DEC);

    vm.expectRevert(abi.encodeWithSelector(Errors.Curve3PoolDepositSwapHelper__InvalidInput.selector, address(other)));
    sipa.sweepWithHelper(address(other), relayer, address(swapHelper), address(0), _depositIntent(), "");
  }

  function test_GivenNonMainnetChain_WhenUsdcDeposited_ThenReverts() external {
    DepositSIPA sipa = _sipa(address(depositRouter));
    deal(address(USDC), address(sipa), AMOUNT_6DEC);
    vm.chainId(31_337);

    vm.expectRevert(abi.encodeWithSelector(Errors.Curve3PoolDepositSwapHelper__InvalidInput.selector, address(USDC)));
    sipa.sweepWithHelper(address(USDC), relayer, address(swapHelper), address(0), _depositIntent(), "");
  }

  function test_GivenPortalForUsdc_WhenDeposited_ThenDirectPathWins() external {
    uint256 usdcFee = 25e4;
    (DepositRouter usdcRouter, OxidePortal usdcPortal) = _deployDepositRouterWithPortal(address(USDC), usdcFee);
    vm.prank(OWNER);
    usdcPortal.initialize(L2_PORTAL);
    uint256 threePoolUsdcBefore = USDC.balanceOf(address(swapHelper.THREE_POOL()));

    _sweepDirect(_sipa(address(usdcRouter)), USDC, AMOUNT_6DEC);

    assertEq(USDC.balanceOf(address(usdcPortal)), AMOUNT_6DEC - usdcFee);
    assertEq(USDC.balanceOf(address(swapHelper.THREE_POOL())), threePoolUsdcBefore);
    assertEq(DAI.balanceOf(address(daiPortal)), 0);
  }

  function test_GivenNonDaiPortal_WhenUsdcDeposited_ThenReverts() external {
    // The swap route only exists for a DepositRouter whose single Portal escrows DAI; behind a non-DAI Portal a USDC
    // deposit has no route.
    (DepositRouter otherRouter, OxidePortal otherPortal) =
      _deployDepositRouterWithPortal(address(new TestERC20("Other", "OTH", OWNER)), FeeLib.DEPOSIT_FEE);
    vm.prank(OWNER);
    otherPortal.initialize(L2_PORTAL);
    DepositSIPA sipa = _sipa(address(otherRouter));
    deal(address(USDC), address(sipa), AMOUNT_6DEC);

    vm.expectRevert(abi.encodeWithSelector(Errors.DepositRouter__NoPortalForToken.selector, address(DAI)));
    sipa.sweepWithHelper(address(USDC), relayer, address(swapHelper), address(0), _depositIntent(), "");
  }

  function test_GivenUnapprovedHelper_WhenSwept_ThenReverts() external {
    DepositSIPA sipa = _sipa(address(depositRouter));
    deal(address(USDC), address(sipa), AMOUNT_6DEC);

    vm.expectRevert(abi.encodeWithSelector(Errors.SIPA__InvalidSwapHelper.selector, address(0xBEEF)));
    sipa.sweepWithHelper(address(USDC), relayer, address(0xBEEF), address(0), _depositIntent(), "");
  }

  function test_GivenSwap_WhenCompleted_ThenAllowancesAreIsolated() external {
    DepositSIPA sipa = _sipa(address(depositRouter));
    _sweepWithHelper(sipa, USDC, AMOUNT_6DEC);

    assertEq(USDC.allowance(address(sipa), address(swapHelper)), 0);
    assertEq(USDC.allowance(address(sipa), address(swapHelper.THREE_POOL())), 0);
    assertEq(USDC.allowance(address(swapHelper), address(swapHelper.THREE_POOL())), type(uint256).max - AMOUNT_6DEC);
    assertEq(USDC.allowance(address(depositRouter), address(swapHelper.THREE_POOL())), 0);
  }

  function test_GivenHelperSweep_WhenSubsidyClaimed_ThenOriginalInputContextIsPassed() external {
    DepositSIPA sipa = _sipa(address(depositRouter));
    RecordingDepositSubsidyManager manager = new RecordingDepositSubsidyManager();
    deal(address(USDC), address(sipa), AMOUNT_6DEC);

    sipa.sweepWithHelper(address(USDC), relayer, address(swapHelper), address(manager), _depositIntent(), "");

    assertEq(manager.caller(), address(sipa));
    assertEq(address(manager.sentToken()), address(USDC));
    assertEq(manager.relayer(), relayer);
  }

  function test_CurveHelperCoinIndicesMatchMainnetPool() external view {
    assertEq(swapHelper.THREE_POOL().coins(0), address(DAI));
    assertEq(swapHelper.THREE_POOL().coins(1), address(USDC));
    assertEq(swapHelper.THREE_POOL().coins(2), address(USDT));
  }

  /// @dev A deposit intent commits to its recipient: intentData is the recipient commitment, intentHash its keccak.
  function _depositIntent() internal pure returns (bytes memory) {
    return abi.encode(RECIPIENT);
  }

  /// @dev A factory-deployed deposit SIPA bound to `_depositRouter`.
  function _sipa(address _depositRouter) internal returns (DepositSIPA) {
    return DepositSIPA(
      sipaFactory.deploySIPA(
        sipaFactory.depositSIPAImplementation(),
        keccak256(_depositIntent()),
        makeAddr(string.concat("recovery", vm.toString(sipaNonce++))),
        ROLLUP_VERSION,
        _depositRouter,
        true
      )
    );
  }

  function _sweepWithHelper(DepositSIPA _sipaContract, IERC20 _token, uint256 _amount) internal returns (uint256) {
    deal(address(_token), address(_sipaContract), _amount);
    _sipaContract.sweepWithHelper(address(_token), relayer, address(swapHelper), address(0), _depositIntent(), "");
    Vm.Gas memory g = vm.lastCallGas();
    return g.gasTotalUsed;
  }

  function _sweepDirect(DepositSIPA _sipaContract, IERC20 _token, uint256 _amount) internal returns (uint256) {
    deal(address(_token), address(_sipaContract), _amount);
    _sipaContract.sweep(address(_token), relayer, address(0), _depositIntent(), "");
    Vm.Gas memory g = vm.lastCallGas();
    return g.gasTotalUsed;
  }

  function _deployDepositRouterWithPortal(address _underlying, uint256 _fee)
    internal
    returns (DepositRouter newRouter, OxidePortal newPortal)
  {
    newPortal = _buildPortalFor(_underlying);
    newRouter =
      new DepositRouter(IRollup(address(rollup)), address(accountRegistry), IOxidePortal(address(newPortal)), _fee);
  }

  function _buildPortalFor(address _underlying) internal returns (OxidePortal) {
    return new OxidePortal(
      OWNER,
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
