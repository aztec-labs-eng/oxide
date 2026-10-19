// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {UniswapV2Library} from "@uniswap/universal-router/contracts/modules/uniswap/v2/UniswapV2Library.sol";
import {IExecutor} from "@core/interfaces/IExecutor.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {Errors as CoreErrors} from "@core/lib/Errors.sol";
import {Errors} from "@periphery/Errors.sol";
import {RecoveryCommitmentLib} from "@periphery/RecoveryCommitmentLib.sol";
import {SwapExecutor} from "@periphery/swap_on_withdraw_feature/SwapExecutor.sol";
import {NonPayableRecipient} from "@test/periphery/EscrowRecoveryTestBase.sol";
import {MockUniswapV2Pair} from "./MockUniswapV2Pair.sol";
import {SwapExecutorTestBase} from "./SwapExecutorTestBase.sol";

contract SwapExecutorTest is SwapExecutorTestBase {
  uint256 internal constant SWAPPED = AMOUNT - FEE - TIP;
  uint256 internal constant GAS_DAI = 20e18;
  uint256 internal constant STABLE_MIN_OUT = 2_447_280_000;
  uint256 internal constant STABLE_MIN_OUT_RATE = 99e4;
  uint256 internal constant LOW_WETH_RATE = 3e14;
  uint256 internal constant PROVER_TIP = 100e18;
  uint256 internal constant EOA_KEY = 0xB0B;

  address internal target = makeAddr("recovery-target");
  uint256 internal deadline;

  function setUp() public override {
    super.setUp();
    deadline = block.timestamp + 1 days;
  }

  function test_UsdcRoutePaysUsdcToRecipient() external {
    _relay(_swapPayload(0), AMOUNT);

    assertEq(usdc.balanceOf(alice), (SWAPPED * USDC_RATE) / 1e18);
    assertEq(dai.balanceOf(relayer), TIP);
    assertEq(dai.balanceOf(feeBeneficiary), FEE);
    _assertExecutorHoldsNothing();
  }

  function test_UsdtRoutePaysUsdtToRecipient() external {
    _relay(_swapPayload(1), AMOUNT);

    assertEq(usdt.balanceOf(alice), (SWAPPED * USDT_RATE) / 1e18);
    assertEq(dai.balanceOf(relayer), TIP);
    assertEq(dai.balanceOf(feeBeneficiary), FEE);
    _assertExecutorHoldsNothing();
  }

  function test_EthRoutePaysEthToRecipient() external {
    _relay(_swapPayload(2), AMOUNT);

    assertEq(alice.balance, _ethOut(SWAPPED));
    assertEq(dai.balanceOf(relayer), TIP);
    assertEq(dai.balanceOf(feeBeneficiary), FEE);
    _assertExecutorHoldsNothing();
  }

  function test_DaiRoutePaysTheRestInDai() external {
    _relay(_swapPayload(3), AMOUNT);

    assertEq(dai.balanceOf(alice), SWAPPED);
    assertEq(alice.balance, 0);
    assertEq(dai.balanceOf(relayer), TIP);
    assertEq(dai.balanceOf(feeBeneficiary), FEE);
    _assertExecutorHoldsNothing();
  }

  function test_TheProverTipStaysInThePortalAndTheRouteGetsTheRest() external {
    IOxidePortal.WithdrawArgs memory args =
      _withdrawArgs(address(swapExecutor), AMOUNT, PROVER_TIP, _encode(_swapPayload(0)), abi.encodePacked(relayer));

    vm.prank(relayer);
    portal.withdraw(args);

    assertEq(usdc.balanceOf(alice), ((AMOUNT - PROVER_TIP - FEE - TIP) * USDC_RATE) / 1e18);
    assertEq(dai.balanceOf(relayer), TIP);
    assertEq(dai.balanceOf(address(portal)), PROVER_TIP);
    _assertExecutorHoldsNothing();
  }

  function test_DaiAtTheExecutorDoesNotChangeThePayouts() external {
    dai.mint(address(swapExecutor), 7e18);

    _relay(_swapPayload(0), AMOUNT);

    assertEq(usdc.balanceOf(alice), (SWAPPED * USDC_RATE) / 1e18);
    assertEq(dai.balanceOf(relayer), TIP);
    assertEq(dai.balanceOf(address(swapExecutor)), 7e18);
  }

  function test_ExecuteSwapsForEveryFlowAndChargesTheFeeOnlyOnAWithdrawal() external {
    for (uint256 flow = 0; flow < 4; flow++) {
      dai.mint(address(swapExecutor), AMOUNT);
      vm.prank(address(portal));
      swapExecutor.execute(IExecutor.Flow(flow), AMOUNT, _encode(_swapPayload(3)), abi.encodePacked(relayer));
    }

    assertEq(dai.balanceOf(alice), SWAPPED + 3 * (AMOUNT - TIP));
    assertEq(dai.balanceOf(relayer), 4 * TIP);
    assertEq(dai.balanceOf(feeBeneficiary), FEE);
    _assertExecutorHoldsNothing();
  }

  function test_ExecuteRevertsForACallerThatIsNotThePortal() external {
    dai.mint(address(swapExecutor), AMOUNT);

    vm.prank(relayer);
    vm.expectRevert(Errors.FeeChargingExecutorBase__UnauthorizedCaller.selector);
    swapExecutor.execute(IExecutor.Flow.Withdrawal, AMOUNT, _encode(_swapPayload(3)), abi.encodePacked(relayer));
  }

  function test_UserPayloadOfTheWrongLengthReverts() external {
    bytes memory payload = _encode(_swapPayload(0));
    bytes memory longer = bytes.concat(payload, hex"00");
    bytes memory shorter = new bytes(payload.length - 1);
    for (uint256 i = 0; i < shorter.length; i++) {
      shorter[i] = payload[i];
    }

    _assertRelayReverts(
      _withdrawArgs(address(swapExecutor), AMOUNT, 0, longer, abi.encodePacked(relayer)),
      abi.encodeWithSelector(SwapExecutor.SwapExecutor__InvalidUserPayload.selector)
    );
    _assertRelayReverts(
      _withdrawArgs(address(swapExecutor), AMOUNT, 0, shorter, abi.encodePacked(relayer)),
      abi.encodeWithSelector(SwapExecutor.SwapExecutor__InvalidUserPayload.selector)
    );
  }

  function test_RelayerPayloadWithWrongLengthReverts() external {
    bytes[3] memory payloads = [bytes(""), abi.encode(relayer), bytes.concat(abi.encodePacked(relayer), hex"00")];
    for (uint256 i = 0; i < payloads.length; i++) {
      _assertRelayReverts(
        _withdrawArgs(address(swapExecutor), AMOUNT, 0, _encode(_swapPayload(0)), payloads[i]),
        abi.encodeWithSelector(SwapExecutor.SwapExecutor__InvalidRelayerPayload.selector)
      );
    }
  }

  function test_ZeroRecipientReverts() external {
    SwapExecutor.UserPayload memory payload = _swapPayload(0);
    payload.recipient = address(0);

    _assertRelayReverts(payload, AMOUNT, abi.encodeWithSelector(SwapExecutor.SwapExecutor__ZeroRecipient.selector));
  }

  function test_TipWithAZeroTipRecipientReverts() external {
    _assertRelayReverts(
      _withdrawArgs(address(swapExecutor), AMOUNT, 0, _encode(_swapPayload(0)), abi.encodePacked(address(0))),
      abi.encodeWithSelector(SwapExecutor.SwapExecutor__ZeroTipRecipient.selector)
    );
  }

  function test_SelfRelayWithoutATipSwapsEverything() external {
    SwapExecutor.UserPayload memory payload = _swapPayload(3);
    payload.relayerTip = 0;
    IOxidePortal.WithdrawArgs memory args =
      _withdrawArgs(address(swapExecutor), AMOUNT, 0, _encode(payload), abi.encodePacked(address(0)));

    vm.prank(alice);
    portal.withdraw(args);

    assertEq(dai.balanceOf(alice), AMOUNT - FEE);
    _assertExecutorHoldsNothing();
  }

  function test_TipLargerThanTheAmountAfterTheFeeReverts() external {
    _assertRelayReverts(
      _swapPayload(0),
      FEE + TIP - 1,
      abi.encodeWithSelector(SwapExecutor.SwapExecutor__TipAndDaiForGasExceedAmount.selector, TIP, 0, TIP - 1)
    );
  }

  function test_TipEqualToTheAmountAfterTheFeePaysOnlyTheFeeAndTheTip() external {
    _relay(_swapPayload(0), FEE + TIP);

    assertEq(dai.balanceOf(feeBeneficiary), FEE);
    assertEq(dai.balanceOf(relayer), TIP);
    assertEq(usdc.balanceOf(alice), 0);
    _assertExecutorHoldsNothing();
  }

  function test_StableOutputExactlyAtMinOutSwaps() external {
    threePool.setRate(address(usdc), STABLE_MIN_OUT_RATE);
    _relay(_swapPayload(0), AMOUNT);

    assertEq(usdc.balanceOf(alice), STABLE_MIN_OUT);
    assertEq(dai.balanceOf(relayer), TIP);
  }

  function test_StableOutputOneUnitBelowMinOutRevertsAndTheWithdrawalStaysPending() external {
    threePool.setRate(address(usdc), STABLE_MIN_OUT_RATE - 1);

    _assertRelayReverts(_swapPayload(0), AMOUNT, bytes("Exchange resulted in fewer coins than expected"));
    assertEq(dai.balanceOf(relayer), 0);
    assertEq(usdc.balanceOf(alice), 0);
  }

  function test_UsdtMinOutMissReverts() external {
    threePool.setRate(address(usdt), 5e5);

    _assertRelayReverts(_swapPayload(1), AMOUNT, bytes("Exchange resulted in fewer coins than expected"));
  }

  function test_EthMinOutMissReverts() external {
    router.setRate(weth, LOW_WETH_RATE);

    _assertRelayReverts(_swapPayload(2), AMOUNT, bytes("MockUniversalRouter: too little received"));
    assertEq(alice.balance, 0);
  }

  function test_EthRouteAcceptsLessEthWhenTheFeedPriceRises() external {
    router.setRate(weth, LOW_WETH_RATE);
    swapFeed.setAnswer(2 * ETH_USD_ANSWER);

    _relay(_swapPayload(2), AMOUNT);

    assertEq(alice.balance, (((SWAPPED * USDC_RATE) / 1e18) * LOW_WETH_RATE) / 1e18);
    assertEq(dai.balanceOf(relayer), TIP);
  }

  function test_EthRouteAcceptsAnswerExactlyAtMaxAge() external {
    vm.warp(10 days);
    swapFeed.setUpdatedAt(block.timestamp - swapExecutor.MAX_PRICE_AGE());
    _relay(_swapPayload(2), AMOUNT);

    assertEq(alice.balance, _ethOut(SWAPPED));
  }

  function test_EthRouteRevertsOnStaleFeed() external {
    vm.warp(10 days);
    uint256 updatedAt = block.timestamp - swapExecutor.MAX_PRICE_AGE() - 1;
    swapFeed.setUpdatedAt(updatedAt);

    _assertRelayReverts(
      _swapPayload(2), AMOUNT, abi.encodeWithSelector(Errors.EthUsdMinOut__StalePrice.selector, updatedAt)
    );
  }

  function test_EthRouteRevertsOnZeroAnswer() external {
    swapFeed.setAnswer(0);

    _assertRelayReverts(
      _swapPayload(2), AMOUNT, abi.encodeWithSelector(Errors.EthUsdMinOut__InvalidPrice.selector, int256(0))
    );
  }

  function test_EthRouteRevertsOnNegativeAnswer() external {
    swapFeed.setAnswer(-1);

    _assertRelayReverts(
      _swapPayload(2), AMOUNT, abi.encodeWithSelector(Errors.EthUsdMinOut__InvalidPrice.selector, int256(-1))
    );
  }

  function test_StableRoutesIgnoreTheFeed() external {
    swapFeed.setAnswer(0);
    vm.warp(10 days);
    swapFeed.setUpdatedAt(1);

    _relay(_swapPayload(0), AMOUNT);
    assertEq(usdc.balanceOf(alice), (SWAPPED * USDC_RATE) / 1e18);

    _relay(_swapPayload(1), AMOUNT);
    assertEq(usdt.balanceOf(alice), (SWAPPED * USDT_RATE) / 1e18);
  }

  function test_UnknownRouteReverts() external {
    _assertRelayReverts(
      _swapPayload(4), AMOUNT, abi.encodeWithSelector(SwapExecutor.SwapExecutor__UnknownRoute.selector, 4)
    );
  }

  function test_DaiForGasPaysPairPricedEthWithTheRoute() external {
    _relay(_gasSwapPayload(0, GAS_DAI), AMOUNT);

    assertEq(alice.balance, _pairEthOut(GAS_DAI));
    assertEq(usdc.balanceOf(alice), ((SWAPPED - GAS_DAI) * USDC_RATE) / 1e18);
    assertEq(dai.balanceOf(relayer), TIP);
    _assertExecutorHoldsNothing();
  }

  function test_DaiForGasOnTheEthRouteReverts() external {
    _assertRelayReverts(
      _gasSwapPayload(2, GAS_DAI),
      AMOUNT,
      abi.encodeWithSelector(SwapExecutor.SwapExecutor__DaiForGasOnEthRoute.selector)
    );
  }

  function test_DaiRouteWithDaiForGasPaysEthAndTheRestInDai() external {
    _relay(_gasSwapPayload(3, GAS_DAI), AMOUNT);

    assertEq(alice.balance, _pairEthOut(GAS_DAI));
    assertEq(dai.balanceOf(alice), SWAPPED - GAS_DAI);
    assertEq(dai.balanceOf(relayer), TIP);
    _assertExecutorHoldsNothing();
  }

  function test_DaiForGasAtTheCapSwapsTheCap() external {
    uint256 cap = swapExecutor.MAX_DAI_FOR_GAS();

    _relay(_gasSwapPayload(3, cap), AMOUNT);

    assertEq(alice.balance, _pairEthOut(cap));
    assertEq(dai.balanceOf(alice), SWAPPED - cap);
    _assertExecutorHoldsNothing();
  }

  function test_DaiForGasAboveTheCapReverts() external {
    uint256 daiForGas = swapExecutor.MAX_DAI_FOR_GAS() + 1;

    _assertRelayReverts(
      _gasSwapPayload(3, daiForGas),
      AMOUNT,
      abi.encodeWithSelector(SwapExecutor.SwapExecutor__DaiForGasExceedsMax.selector, daiForGas)
    );
  }

  function test_DaiForGasEqualToTheAmountAfterTheFeeAndTheTipPaysOnlyEth() external {
    _relay(_gasSwapPayload(0, GAS_DAI), FEE + TIP + GAS_DAI);

    assertEq(alice.balance, _pairEthOut(GAS_DAI));
    assertEq(usdc.balanceOf(alice), 0);
    assertEq(dai.balanceOf(relayer), TIP);
    _assertExecutorHoldsNothing();
  }

  function test_DaiForGasAboveTheAmountAfterTheFeeAndTheTipReverts() external {
    _assertRelayReverts(
      _gasSwapPayload(0, GAS_DAI),
      FEE + TIP + GAS_DAI - 1,
      abi.encodeWithSelector(
        SwapExecutor.SwapExecutor__TipAndDaiForGasExceedAmount.selector, TIP, GAS_DAI, TIP + GAS_DAI - 1
      )
    );
  }

  function test_DaiForGasThatPaysExactlyMinEthForGasSwaps() external {
    SwapExecutor.UserPayload memory payload = _gasSwapPayload(3, GAS_DAI);
    payload.minEthForGas = _pairEthOut(GAS_DAI);

    _relay(payload, AMOUNT);

    assertEq(alice.balance, _pairEthOut(GAS_DAI));
    assertEq(dai.balanceOf(alice), SWAPPED - GAS_DAI);
    _assertExecutorHoldsNothing();
  }

  function test_DaiForGasThatPaysLessThanMinEthForGasReverts() external {
    SwapExecutor.UserPayload memory payload = _gasSwapPayload(3, GAS_DAI);
    payload.minEthForGas = _pairEthOut(GAS_DAI) + 1;

    _assertRelayReverts(
      payload,
      AMOUNT,
      abi.encodeWithSelector(
        SwapExecutor.SwapExecutor__EthForGasBelowMin.selector, _pairEthOut(GAS_DAI), _pairEthOut(GAS_DAI) + 1
      )
    );
  }

  function test_DustDaiForGasIsLeftToTheRoute() external {
    assertEq(_pairEthOut(1), 0);

    _relay(_gasSwapPayload(3, 1), AMOUNT);

    assertEq(alice.balance, 0);
    assertEq(dai.balanceOf(alice), SWAPPED);
    _assertExecutorHoldsNothing();
  }

  function test_DaiForGasRevertsWhenThePairHasNoLiquidity() external {
    swapExecutor = _deployExecutor(weth, new MockUniswapV2Pair(address(dai), weth));

    _assertRelayReverts(
      _gasSwapPayload(3, GAS_DAI), AMOUNT, abi.encodeWithSelector(UniswapV2Library.InvalidReserves.selector)
    );
  }

  function test_DaiForGasWorksWhenWethIsToken0() external {
    address lowWeth = _deployWethAt(address(0x1000));
    assertLt(uint160(lowWeth), uint160(address(dai)));
    MockUniswapV2Pair lowPair = _deployFundedPair(lowWeth);
    swapExecutor = _deployExecutor(lowWeth, lowPair);

    _relay(_gasSwapPayload(3, GAS_DAI), AMOUNT);

    assertEq(lowPair.token0(), lowWeth);
    assertEq(alice.balance, _pairEthOut(GAS_DAI));
    assertEq(dai.balanceOf(alice), SWAPPED - GAS_DAI);
    assertEq(IERC20(lowWeth).balanceOf(address(swapExecutor)), 0);
    _assertExecutorHoldsNothing();
  }

  function test_DaiForGasToNonPayableRecipientReverts() external {
    SwapExecutor.UserPayload memory payload = _gasSwapPayload(3, GAS_DAI);
    payload.recipient = address(new NonPayableRecipient());

    _assertRelayReverts(payload, AMOUNT, abi.encodeWithSelector(SwapExecutor.SwapExecutor__EthTransferFailed.selector));
  }

  function test_ExecutorAcceptsEthOnlyFromWeth() external {
    (bool success, bytes memory reason) = payable(address(swapExecutor)).call{value: 1 ether}("");

    assertFalse(success);
    assertEq(reason, abi.encodeWithSelector(SwapExecutor.SwapExecutor__EthNotFromWeth.selector));
    assertEq(address(swapExecutor).balance, 0);
  }

  function test_WhenTheSwapCannotRun_ThenWithdrawInDaiPaysTheDaiAfterTheFeeToTheTarget() external {
    threePool.setRate(address(usdc), 5e5);
    IOxidePortal.WithdrawArgs memory args = _swapArgs(_swapPayload(0), AMOUNT);
    _assertRelayReverts(args, bytes("Exchange resulted in fewer coins than expected"));

    bytes memory signature = _signWithPasskey(_recoveryDigest(args.withdrawalId, target, deadline));
    vm.expectEmit(true, true, true, true, address(swapExecutor));
    emit SwapExecutor.WithdrawnInDai(args.withdrawalId, target, AMOUNT - FEE);
    vm.prank(makeAddr("anyone"));
    swapExecutor.withdrawInDai(args, RECOVERY_SALT, address(recoveryAccount), signature, target, deadline);

    assertEq(dai.balanceOf(target), AMOUNT - FEE);
    assertEq(dai.balanceOf(feeBeneficiary), FEE);
    assertEq(dai.balanceOf(relayer), 0);
    assertTrue(portal.$isWithdrawalSpent(args.withdrawalId));
    _assertExecutorHoldsNothing();
  }

  function test_WithdrawInDaiAcceptsAnEoaSignature() external {
    address eoa = vm.addr(EOA_KEY);
    IOxidePortal.WithdrawArgs memory args = _swapArgs(_payloadRecoverableBy(eoa), AMOUNT);
    bytes memory signature = _signWithEoa(EOA_KEY, _recoveryDigest(args.withdrawalId, target, deadline));

    swapExecutor.withdrawInDai(args, RECOVERY_SALT, eoa, signature, target, deadline);

    assertEq(dai.balanceOf(target), AMOUNT - FEE);
    _assertExecutorHoldsNothing();
  }

  function test_WithdrawInDaiPaysTheAmountLessTheProverTipAndTheFee() external {
    IOxidePortal.WithdrawArgs memory args =
      _withdrawArgs(address(swapExecutor), AMOUNT, PROVER_TIP, _encode(_swapPayload(0)), abi.encodePacked(relayer));
    bytes memory signature = _signWithPasskey(_recoveryDigest(args.withdrawalId, target, deadline));

    vm.expectEmit(true, true, true, true, address(swapExecutor));
    emit SwapExecutor.WithdrawnInDai(args.withdrawalId, target, AMOUNT - PROVER_TIP - FEE);
    swapExecutor.withdrawInDai(args, RECOVERY_SALT, address(recoveryAccount), signature, target, deadline);

    assertEq(dai.balanceOf(target), AMOUNT - PROVER_TIP - FEE);
    assertEq(dai.balanceOf(address(portal)), PROVER_TIP);
    _assertExecutorHoldsNothing();
  }

  function test_WithdrawInDaiIgnoresTheRelayerPayload() external {
    IOxidePortal.WithdrawArgs memory args =
      _withdrawArgs(address(swapExecutor), AMOUNT, 0, _encode(_swapPayload(0)), "");

    _withdrawInDai(args, target, deadline);

    assertEq(dai.balanceOf(target), AMOUNT - FEE);
  }

  function test_WithdrawInDaiPaysNothingWhenTheFeeTakesTheWholeAmount() external {
    IOxidePortal.WithdrawArgs memory args = _swapArgs(_swapPayload(0), FEE - 1);
    bytes memory signature = _signWithPasskey(_recoveryDigest(args.withdrawalId, target, deadline));

    vm.expectEmit(true, true, true, true, address(swapExecutor));
    emit SwapExecutor.WithdrawnInDai(args.withdrawalId, target, 0);
    swapExecutor.withdrawInDai(args, RECOVERY_SALT, address(recoveryAccount), signature, target, deadline);

    assertEq(dai.balanceOf(feeBeneficiary), FEE - 1);
    assertEq(dai.balanceOf(target), 0);
    _assertExecutorHoldsNothing();
  }

  function test_WithdrawInDaiAcceptsTheDeadlineItself() external {
    IOxidePortal.WithdrawArgs memory args = _swapArgs(_swapPayload(0), AMOUNT);
    vm.warp(deadline);

    _withdrawInDai(args, target, deadline);

    assertEq(dai.balanceOf(target), AMOUNT - FEE);
  }

  function test_WithdrawInDaiRevertsAfterTheDeadline() external {
    IOxidePortal.WithdrawArgs memory args = _swapArgs(_swapPayload(0), AMOUNT);
    bytes memory signature = _signWithPasskey(_recoveryDigest(args.withdrawalId, target, deadline));
    vm.warp(deadline + 1);

    vm.expectRevert(abi.encodeWithSelector(SwapExecutor.SwapExecutor__RecoveryExpired.selector, deadline));
    swapExecutor.withdrawInDai(args, RECOVERY_SALT, address(recoveryAccount), signature, target, deadline);
  }

  function test_WithdrawInDaiRevertsForAZeroTarget() external {
    IOxidePortal.WithdrawArgs memory args = _swapArgs(_swapPayload(0), AMOUNT);
    bytes memory signature = _signWithPasskey(_recoveryDigest(args.withdrawalId, address(0), deadline));

    vm.expectRevert(SwapExecutor.SwapExecutor__ZeroTarget.selector);
    swapExecutor.withdrawInDai(args, RECOVERY_SALT, address(recoveryAccount), signature, address(0), deadline);
  }

  function test_WithdrawInDaiRevertsWithAWrongSalt() external {
    IOxidePortal.WithdrawArgs memory args = _swapArgs(_swapPayload(0), AMOUNT);
    bytes memory signature = _signWithPasskey(_recoveryDigest(args.withdrawalId, target, deadline));

    vm.expectRevert(SwapExecutor.SwapExecutor__RecoveryCommitmentMismatch.selector);
    swapExecutor.withdrawInDai(args, keccak256("wrong-salt"), address(recoveryAccount), signature, target, deadline);
  }

  function test_WithdrawInDaiRevertsWithAnotherAccount() external {
    IOxidePortal.WithdrawArgs memory args = _swapArgs(_swapPayload(0), AMOUNT);
    address eoa = vm.addr(EOA_KEY);
    bytes memory signature = _signWithEoa(EOA_KEY, _recoveryDigest(args.withdrawalId, target, deadline));

    vm.expectRevert(SwapExecutor.SwapExecutor__RecoveryCommitmentMismatch.selector);
    swapExecutor.withdrawInDai(args, RECOVERY_SALT, eoa, signature, target, deadline);
  }

  function test_WithdrawInDaiRevertsWithASignatureOfAnotherKey() external {
    IOxidePortal.WithdrawArgs memory args = _swapArgs(_payloadRecoverableBy(vm.addr(EOA_KEY)), AMOUNT);
    bytes memory signature = _signWithEoa(EOA_KEY + 1, _recoveryDigest(args.withdrawalId, target, deadline));

    vm.expectRevert(SwapExecutor.SwapExecutor__InvalidSignature.selector);
    swapExecutor.withdrawInDai(args, RECOVERY_SALT, vm.addr(EOA_KEY), signature, target, deadline);
  }

  function test_WithdrawInDaiRevertsWithASignatureForAnotherTarget() external {
    IOxidePortal.WithdrawArgs memory args = _swapArgs(_swapPayload(0), AMOUNT);
    bytes memory signature = _signWithPasskey(_recoveryDigest(args.withdrawalId, target, deadline));

    vm.expectRevert(SwapExecutor.SwapExecutor__InvalidSignature.selector);
    swapExecutor.withdrawInDai(args, RECOVERY_SALT, address(recoveryAccount), signature, makeAddr("thief"), deadline);
  }

  function test_WithdrawInDaiRevertsWithASignatureForAnotherWithdrawal() external {
    IOxidePortal.WithdrawArgs memory signed = _swapArgs(_swapPayload(0), AMOUNT);
    IOxidePortal.WithdrawArgs memory other = _swapArgs(_swapPayload(0), AMOUNT);
    bytes memory signature = _signWithPasskey(_recoveryDigest(signed.withdrawalId, target, deadline));

    vm.expectRevert(SwapExecutor.SwapExecutor__InvalidSignature.selector);
    swapExecutor.withdrawInDai(other, RECOVERY_SALT, address(recoveryAccount), signature, target, deadline);
  }

  function test_WithdrawInDaiRevertsForAWithdrawalToAnotherExecutor() external {
    IOxidePortal.WithdrawArgs memory args = _withdrawArgs(
      address(plainWithdrawalExecutor), AMOUNT, 0, _encode(_swapPayload(0)), abi.encode(relayer, address(0))
    );
    bytes memory signature = _signWithPasskey(_recoveryDigest(args.withdrawalId, target, deadline));

    vm.expectRevert(SwapExecutor.SwapExecutor__NotThisExecutor.selector);
    swapExecutor.withdrawInDai(args, RECOVERY_SALT, address(recoveryAccount), signature, target, deadline);
  }

  function test_WithdrawInDaiRevertsForAPayloadOfTheWrongLength() external {
    IOxidePortal.WithdrawArgs memory args = _withdrawArgs(
      address(swapExecutor), AMOUNT, 0, bytes.concat(_encode(_swapPayload(0)), hex"00"), abi.encodePacked(relayer)
    );
    bytes memory signature = _signWithPasskey(_recoveryDigest(args.withdrawalId, target, deadline));

    vm.expectRevert(SwapExecutor.SwapExecutor__InvalidUserPayload.selector);
    swapExecutor.withdrawInDai(args, RECOVERY_SALT, address(recoveryAccount), signature, target, deadline);
  }

  function test_WithdrawInDaiCannotFinalizeAWithdrawalTwice() external {
    IOxidePortal.WithdrawArgs memory args = _swapArgs(_swapPayload(0), AMOUNT);
    _withdrawInDai(args, target, deadline);
    bytes memory signature = _signWithPasskey(_recoveryDigest(args.withdrawalId, target, deadline));

    vm.expectRevert(CoreErrors.OxidePortal__WithdrawalAlreadyClaimed.selector);
    swapExecutor.withdrawInDai(args, RECOVERY_SALT, address(recoveryAccount), signature, target, deadline);
  }

  function test_WithdrawInDaiCannotFinalizeARelayedWithdrawal() external {
    IOxidePortal.WithdrawArgs memory args = _relay(_swapPayload(0), AMOUNT);
    bytes memory signature = _signWithPasskey(_recoveryDigest(args.withdrawalId, target, deadline));

    vm.expectRevert(CoreErrors.OxidePortal__WithdrawalAlreadyClaimed.selector);
    swapExecutor.withdrawInDai(args, RECOVERY_SALT, address(recoveryAccount), signature, target, deadline);
  }

  function test_ARelayAfterWithdrawInDaiInTheSameTransactionSwaps() external {
    _withdrawInDai(_swapArgs(_swapPayload(0), AMOUNT), target, deadline);

    _relay(_swapPayload(0), AMOUNT);

    assertEq(dai.balanceOf(target), AMOUNT - FEE);
    assertEq(threePool.lastDx(), SWAPPED);
    assertEq(usdc.balanceOf(alice), (SWAPPED * USDC_RATE) / 1e18);
    assertEq(dai.balanceOf(relayer), TIP);
    _assertExecutorHoldsNothing();
  }

  function _payloadRecoverableBy(address _account) internal view returns (SwapExecutor.UserPayload memory payload) {
    payload = _swapPayload(0);
    payload.recoveryCommitment = RecoveryCommitmentLib.deriveRecoveryCommitment(RECOVERY_SALT, _account);
  }

  function _withdrawInDai(IOxidePortal.WithdrawArgs memory _args, address _target, uint256 _deadline) internal {
    bytes memory signature = _signWithPasskey(_recoveryDigest(_args.withdrawalId, _target, _deadline));
    swapExecutor.withdrawInDai(_args, RECOVERY_SALT, address(recoveryAccount), signature, _target, _deadline);
  }
}
