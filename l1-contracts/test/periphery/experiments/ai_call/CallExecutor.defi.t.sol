// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {CallExecutor} from "@periphery/experiments/ai_call/CallExecutor.sol";
import {CallExecutorHelpers} from "@test/periphery/experiments/ai_call/CallExecutorTestBase.sol";
import {
  AiCallAavePool,
  AiCallBalancerVault,
  AiCallComet,
  AiCallCurveStablePool,
  AiCallLitePsm,
  AiCallPendleRouter,
  AiCallPermit2,
  AiCallPermit2Puller,
  AiCallPositionBook,
  AiCallSavingsDai
} from "@test/periphery/experiments/ai_call/mocks/AiCallDefiMocks.sol";
import {AiCallToken} from "@test/periphery/experiments/ai_call/mocks/AiCallMocks.sol";
import {Test} from "forge-std/Test.sol";

contract CallExecutorPermit2AndQueryTest is CallExecutorHelpers {
  uint256 internal constant AMOUNT = 1000e18;
  uint256 internal constant SPEND = AMOUNT - RELAYER_TIP;
  bytes32 internal constant MARKET = keccak256("market");

  CallExecutor internal executor;
  AiCallPermit2 internal permit2;
  AiCallPermit2Puller internal puller;
  AiCallPositionBook internal book;

  function setUp() public override {
    super.setUp();
    _registerSigner();
    executor = new CallExecutor(IOxidePortal(address(portal)));
    permit2 = new AiCallPermit2();
    puller = new AiCallPermit2Puller(permit2);
    book = new AiCallPositionBook();
    underlying.mint(address(portal), 100 * AMOUNT);
  }

  function _run(CallExecutor.UserPayload memory _p) internal {
    vm.prank(RELAYER);
    portal.withdraw(_callWithdrawArgs(portal, address(executor), AMOUNT, abi.encode(_p)));
  }

  function _pullPayload(address _permit2) internal view returns (CallExecutor.UserPayload memory p) {
    bytes memory callData = abi.encodeCall(puller.pull, (address(underlying), uint160(SPEND), L1_RECIPIENT));
    p = _payload(address(puller), callData, SPEND, _oneCheck(address(underlying), L1_RECIPIENT, SPEND));
    p.permit2 = _permit2;
  }

  function _queryCheck(uint256 _minDelta, bytes memory _query)
    internal
    view
    returns (CallExecutor.OutputCheck[] memory checks)
  {
    checks = new CallExecutor.OutputCheck[](1);
    checks[0] =
      CallExecutor.OutputCheck({token: address(book), account: L1_RECIPIENT, minDelta: _minDelta, query: _query});
  }

  function test_GivenPermit2_WhenTheTargetPullsThroughIt_ThenTheCallSettlesAndBothApprovalsEnd() external {
    _run(_pullPayload(address(permit2)));

    assertEq(underlying.balanceOf(L1_RECIPIENT), SPEND, "the target pulls the spend through Permit2");
    assertEq(underlying.allowance(address(executor), address(permit2)), 0, "the token approval to Permit2 ends");
    (uint160 amount,,) = permit2.allowance(address(executor), address(underlying), address(puller));
    assertEq(amount, 0, "the Permit2 allowance to the target ends");
    assertEq(underlying.balanceOf(address(executor)), 0, "the executor holds no asset");
  }

  function test_GivenNoPermit2_WhenTheTargetPullsThroughPermit2_ThenTheFundsFallBack() external {
    uint256 inboxBefore = inbox.callCount();
    _run(_pullPayload(address(0)));

    assertEq(underlying.balanceOf(L1_RECIPIENT), 0, "the target cannot pull without a Permit2 allowance");
    assertEq(inbox.callCount(), inboxBefore + 1, "the funds fall back into the portal");
  }

  function test_GivenAPermit2WithoutCode_WhenTheCallRuns_ThenThePayloadFallsBack() external {
    uint256 inboxBefore = inbox.callCount();
    _run(_pullPayload(address(0xDEAD)));

    assertEq(underlying.balanceOf(L1_RECIPIENT), 0, "the call does not run");
    assertEq(inbox.callCount(), inboxBefore + 1, "the funds fall back into the portal");
  }

  function test_GivenAViewCheck_WhenThePositionGrows_ThenTheCallSettles() external {
    bytes memory callData = abi.encodeCall(book.supply, (MARKET, IERC20(address(underlying)), SPEND, L1_RECIPIENT));
    bytes memory query = abi.encodeCall(book.position, (MARKET, L1_RECIPIENT));
    _run(_payload(address(book), callData, SPEND, _queryCheck(SPEND * 1e6, query)));

    (uint256 shares,,) = book.position(MARKET, L1_RECIPIENT);
    assertEq(shares, SPEND * 1e6, "the recipient holds the position");
  }

  function test_GivenAViewCheck_WhenThePositionGrowsTooLittle_ThenTheFundsFallBack() external {
    uint256 inboxBefore = inbox.callCount();
    bytes memory callData = abi.encodeCall(book.supply, (MARKET, IERC20(address(underlying)), SPEND, L1_RECIPIENT));
    bytes memory query = abi.encodeCall(book.position, (MARKET, L1_RECIPIENT));
    _run(_payload(address(book), callData, SPEND, _queryCheck(SPEND * 1e6 + 1, query)));

    (uint256 shares,,) = book.position(MARKET, L1_RECIPIENT);
    assertEq(shares, 0, "the supply is undone");
    assertEq(inbox.callCount(), inboxBefore + 1, "the funds fall back into the portal");
  }

  function test_GivenAViewCheckThatReverts_WhenTheCallRuns_ThenTheFundsFallBack() external {
    uint256 inboxBefore = inbox.callCount();
    bytes memory callData = abi.encodeCall(book.supply, (MARKET, IERC20(address(underlying)), SPEND, L1_RECIPIENT));
    _run(_payload(address(book), callData, SPEND, _queryCheck(1, hex"deadbeef")));

    assertEq(inbox.callCount(), inboxBefore + 1, "the funds fall back into the portal");
  }
}

contract AiCallDefiMocksTest is Test {
  address internal constant ALICE = address(0xA11CE);
  address internal constant BOB = address(0xB0B);

  AiCallToken internal dai;
  AiCallToken internal usdc;

  function setUp() public {
    dai = new AiCallToken();
    usdc = new AiCallToken();
    dai.mint(ALICE, 1000e18);
  }

  function _approve(address _spender) internal {
    vm.prank(ALICE);
    dai.approve(_spender, type(uint256).max);
  }

  function test_WhenAUserSuppliesToAave_ThenTheATokenAccruesTheRate() external {
    AiCallAavePool pool = new AiCallAavePool(IERC20(address(dai)), 0.05e27, "Aave DAI", "aDAI");
    dai.mint(address(pool.A_TOKEN()), 1000e18);
    _approve(address(pool));
    vm.prank(ALICE);
    pool.supply(address(dai), 100e18, BOB, 0);

    assertEq(pool.A_TOKEN().balanceOf(BOB), 100e18, "onBehalfOf gets the aTokens");
    vm.warp(block.timestamp + 365 days);
    assertEq(pool.A_TOKEN().balanceOf(BOB), 105e18, "a year at 5% adds 5 DAI");
  }

  function test_WhenAUserSuppliesToComet_ThenTheDestinationBalanceAccrues() external {
    AiCallComet comet = new AiCallComet(address(dai), 400);
    _approve(address(comet));
    vm.prank(ALICE);
    comet.supplyTo(BOB, address(dai), 100e18);

    assertEq(comet.balanceOf(BOB), 100e18, "dst gets the base balance");
    vm.warp(block.timestamp + 365 days);
    assertEq(comet.balanceOf(BOB), 104e18, "a year at 4% adds 4 DAI");
  }

  function test_WhenAUserExchangesOrAddsLiquidityOnCurve_ThenTheReceiverGetsTheOutput() external {
    AiCallCurveStablePool curve =
      new AiCallCurveStablePool(IERC20(address(dai)), IERC20(address(usdc)), "Curve DAI/USDC", "DAIUSDC-ng");
    usdc.mint(address(this), 1000e18);
    dai.mint(address(this), 1000e18);
    dai.approve(address(curve), type(uint256).max);
    usdc.approve(address(curve), type(uint256).max);
    uint256[] memory seed = new uint256[](2);
    seed[0] = 1000e18;
    seed[1] = 1000e18;
    curve.add_liquidity(seed, 0, address(this));
    _approve(address(curve));

    vm.prank(ALICE);
    uint256 dy = curve.exchange(0, 1, 100e18, 0, BOB);
    assertEq(usdc.balanceOf(BOB), dy, "the receiver gets the output");
    assertEq(dy, 100e18 - 0.04e18, "the pool takes a 4 bps fee");

    uint256[] memory amounts = new uint256[](2);
    amounts[0] = 100e18;
    vm.prank(ALICE);
    uint256 lp = curve.add_liquidity(amounts, 0, BOB);
    assertEq(curve.balanceOf(BOB), lp, "the receiver gets the LP tokens");
    assertGt(lp, 0, "a single-sided deposit mints LP tokens");
  }

  function test_WhenAUserDepositsToSavingsDaiWithAReferral_ThenTheReceiverGetsShares() external {
    AiCallSavingsDai sdai = new AiCallSavingsDai(IERC20(address(dai)));
    _approve(address(sdai));
    vm.expectEmit(address(sdai));
    emit AiCallSavingsDai.Referral(7, BOB, 100e18, 100e18);
    vm.prank(ALICE);
    sdai.deposit(100e18, BOB, 7);

    assertEq(sdai.balanceOf(BOB), 100e18, "the receiver gets the shares");
  }

  function test_WhenAUserBuysGemFromThePsm_ThenThePsmPullsDaiWithTheFee() external {
    AiCallLitePsm psm = new AiCallLitePsm(IERC20(address(dai)), IERC20(address(usdc)), 18);
    psm.file("tout", 0.001e18);
    usdc.mint(address(psm), 1000e18);
    _approve(address(psm));
    vm.prank(ALICE);
    uint256 daiIn = psm.buyGem(BOB, 100e18);

    assertEq(daiIn, 100.1e18, "the PSM takes the fee in DAI");
    assertEq(usdc.balanceOf(BOB), 100e18, "usr gets the exact gem amount");
  }

  function test_WhenAUserSwapsOnBalancer_ThenTheRecipientGetsTheOutput() external {
    AiCallBalancerVault vault = new AiCallBalancerVault();
    bytes32 poolId = vault.registerPool(address(dai), address(usdc), 0.999e18);
    usdc.mint(address(vault), 1000e18);
    _approve(address(vault));
    AiCallBalancerVault.SingleSwap memory single = AiCallBalancerVault.SingleSwap({
      poolId: poolId,
      kind: AiCallBalancerVault.SwapKind.GIVEN_IN,
      assetIn: address(dai),
      assetOut: address(usdc),
      amount: 100e18,
      userData: ""
    });
    AiCallBalancerVault.FundManagement memory funds = AiCallBalancerVault.FundManagement({
      sender: ALICE, fromInternalBalance: false, recipient: payable(BOB), toInternalBalance: false
    });
    vm.prank(ALICE);
    uint256 out = vault.swap(single, funds, 0, block.timestamp);

    assertEq(usdc.balanceOf(BOB), out, "the recipient gets the output");
    assertEq(out, (100e18 - 0.05e18) * 0.999e18 / 1e18, "the pool takes 5 bps and pays the rate");

    funds.sender = BOB;
    vm.prank(ALICE);
    vm.expectRevert(AiCallBalancerVault.AiCallBalancerVault__SenderNotCaller.selector);
    vault.swap(single, funds, 0, block.timestamp);
  }

  function test_WhenAUserBuysPtOnPendle_ThenTheReceiverGetsThePt() external {
    AiCallPendleRouter router = new AiCallPendleRouter();
    AiCallToken pt = new AiCallToken();
    address market = address(0x7E7);
    router.setMarket(market, IERC20(address(dai)), IERC20(address(pt)), 0.95e18);
    pt.mint(address(router), 1000e18);
    _approve(address(router));
    AiCallPendleRouter.LimitOrderData memory limit;
    vm.prank(ALICE);
    (uint256 ptOut,,) = router.swapExactTokenForPt(
      BOB,
      market,
      0,
      AiCallPendleRouter.ApproxParams({
        guessMin: 0, guessMax: type(uint256).max, guessOffchain: 0, maxIteration: 256, eps: 1e14
      }),
      AiCallPendleRouter.TokenInput({
        tokenIn: address(dai),
        netTokenIn: 95e18,
        tokenMintSy: address(dai),
        pendleSwap: address(0),
        swapData: AiCallPendleRouter.SwapData({
          swapType: AiCallPendleRouter.SwapType.NONE, extRouter: address(0), extCalldata: "", needScale: false
        })
      }),
      limit
    );

    assertEq(ptOut, 100e18, "95 DAI buys 100 PT at 0.95");
    assertEq(pt.balanceOf(BOB), ptOut, "the receiver gets the PT");
  }
}
