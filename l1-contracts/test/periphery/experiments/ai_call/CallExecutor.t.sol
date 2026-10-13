// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {IExecutor} from "@core/interfaces/IExecutor.sol";
import {CallExecutor} from "@periphery/experiments/ai_call/CallExecutor.sol";
import {CallExecutorHelpers} from "@test/periphery/experiments/ai_call/CallExecutorTestBase.sol";
import {
  AiCallVault,
  AiCallRevertingTarget,
  AiCallGasBurner,
  AiCallMockRouter,
  AiCallToken
} from "@test/periphery/experiments/ai_call/mocks/AiCallMocks.sol";

contract CallExecutorTest is CallExecutorHelpers {
  uint256 internal constant AMOUNT = 1000e18;

  CallExecutor internal executor;
  AiCallVault internal vault;
  uint256 internal inboxBefore;

  function setUp() public override {
    super.setUp();
    _initialize();
    _registerSigner();
    executor = new CallExecutor(IOxidePortal(address(portal)));
    vault = new AiCallVault(address(underlying));
    underlying.mint(address(portal), 100 * AMOUNT);
  }

  function _deposit(uint256 _assets) internal view returns (bytes memory) {
    return abi.encodeCall(vault.deposit, (_assets, L1_RECIPIENT));
  }

  function _withdraw(CallExecutor.UserPayload memory _p) internal {
    IOxidePortal.WithdrawArgs memory args = _callWithdrawArgs(portal, address(executor), AMOUNT, abi.encode(_p));
    inboxBefore = inbox.callCount();
    vm.prank(RELAYER);
    portal.withdraw(args);
  }

  function _assertExecutorClean(address _target) internal view {
    assertEq(underlying.balanceOf(address(executor)), 0, "the executor holds no asset");
    assertEq(underlying.allowance(address(executor), _target), 0, "the target keeps no allowance");
    assertEq(underlying.allowance(address(executor), address(portal)), 0, "the portal keeps no allowance");
  }

  function _assertFellBackIntoPortal() internal view {
    assertEq(underlying.balanceOf(RELAYER), FALLBACK_RELAYER_TIP, "the relayer gets the fallback tip");
    assertEq(inbox.callCount(), inboxBefore + 1, "the fallback makes one deposit");
    (,,, bytes32 secretHash) = inbox.calls(inboxBefore);
    assertEq(secretHash, FALLBACK_COMMITMENT, "the deposit goes to the fallback commitment");
  }

  function test_WhenTheCallMeetsItsChecks_ThenTheRecipientGetsSharesAndTheLeftoverIsRedeposited() external {
    uint256 spend = 900e18;
    _withdraw(_payload(address(vault), _deposit(spend), spend, _oneCheck(address(vault), L1_RECIPIENT, spend)));

    assertEq(vault.balanceOf(L1_RECIPIENT), spend, "the recipient gets the shares");
    assertEq(underlying.balanceOf(RELAYER), RELAYER_TIP, "the relayer gets the tip");
    assertEq(inbox.callCount(), inboxBefore + 1, "the leftover is redeposited");
    _assertExecutorClean(address(vault));
  }

  function test_WhenTheCallSpendsEverything_ThenNothingIsRedeposited() external {
    uint256 spend = AMOUNT - RELAYER_TIP;
    _withdraw(_payload(address(vault), _deposit(spend), spend, _oneCheck(address(vault), L1_RECIPIENT, spend)));

    assertEq(vault.balanceOf(L1_RECIPIENT), spend);
    assertEq(inbox.callCount(), inboxBefore);
    _assertExecutorClean(address(vault));
  }

  function test_WhenTheTargetReverts_ThenTheFundsFallBackIntoThePortal() external {
    AiCallRevertingTarget target = new AiCallRevertingTarget();
    vm.expectEmit(true, false, false, false, address(executor));
    emit CallExecutor.FellBack(CallExecutor.FallbackReason.CallFailed, 0, 0, "");
    _withdraw(_payload(address(target), abi.encodeCall(target.poke, ()), 1, _oneCheck(address(vault), L1_RECIPIENT, 1)));

    _assertFellBackIntoPortal();
    _assertExecutorClean(address(target));
  }

  function test_WhenAnOutputCheckFails_ThenTheCallIsUndoneAndTheFundsFallBack() external {
    uint256 spend = 900e18;
    _withdraw(_payload(address(vault), _deposit(spend), spend, _oneCheck(address(vault), L1_RECIPIENT, spend + 1)));

    assertEq(vault.balanceOf(L1_RECIPIENT), 0, "the deposit is undone");
    assertEq(underlying.balanceOf(address(vault)), 0, "the vault holds nothing");
    _assertFellBackIntoPortal();
    _assertExecutorClean(address(vault));
  }

  function test_WhenTheCallMovesMoreThanMaxSpend_ThenTheFundsFallBack() external {
    bytes memory transfer = abi.encodeCall(IERC20.transfer, (L1_RECIPIENT, 101e18));
    _withdraw(_payload(address(underlying), transfer, 100e18, _oneCheck(address(underlying), L1_RECIPIENT, 1)));

    assertEq(underlying.balanceOf(L1_RECIPIENT), 0, "the transfer is undone");
    _assertFellBackIntoPortal();
  }

  function test_WhenTheDeadlinePassed_ThenTheCallIsSkipped() external {
    CallExecutor.UserPayload memory p =
      _payload(address(vault), _deposit(10e18), 10e18, _oneCheck(address(vault), L1_RECIPIENT, 10e18));
    p.deadline = block.timestamp - 1;
    vm.expectEmit(true, false, false, false, address(executor));
    emit CallExecutor.FellBack(CallExecutor.FallbackReason.DeadlinePassed, 0, 0, "");
    _withdraw(p);

    assertEq(vault.balanceOf(L1_RECIPIENT), 0);
    _assertFellBackIntoPortal();
  }

  function test_WhenMaxSpendExceedsTheAmount_ThenThePayloadFallsBack() external {
    CallExecutor.UserPayload memory p =
      _payload(address(vault), _deposit(AMOUNT), AMOUNT, _oneCheck(address(vault), L1_RECIPIENT, 1));
    vm.expectEmit(true, false, false, false, address(executor));
    emit CallExecutor.FellBack(CallExecutor.FallbackReason.InvalidPayload, 0, 0, "");
    _withdraw(p);

    _assertFellBackIntoPortal();
  }

  function test_WhenThereAreNoOutputChecks_ThenThePayloadFallsBack() external {
    CallExecutor.OutputCheck[] memory none = new CallExecutor.OutputCheck[](0);
    _withdraw(_payload(address(vault), _deposit(10e18), 10e18, none));

    assertEq(vault.balanceOf(L1_RECIPIENT), 0);
    _assertFellBackIntoPortal();
  }

  function test_WhenTheRelayerSendsTooLittleGas_ThenTheWithdrawalRevertsAndStaysPending() external {
    AiCallGasBurner burner = new AiCallGasBurner();
    CallExecutor.UserPayload memory p =
      _payload(address(burner), abi.encodeCall(burner.burn, (10)), 0, _oneCheck(address(0), L1_RECIPIENT, 0));
    p.minGas = 5_000_000;
    IOxidePortal.WithdrawArgs memory args = _callWithdrawArgs(portal, address(executor), AMOUNT, abi.encode(p));

    vm.prank(RELAYER);
    (bool success, bytes memory reason) = address(portal).call{gas: 2_000_000}(abi.encodeCall(portal.withdraw, (args)));
    assertFalse(success, "the relay reverts");
    assertEq(bytes4(reason), CallExecutor.CallExecutor__InsufficientGas.selector, "the gas floor stops the relay");
    assertFalse(portal.$isWithdrawalSpent(args.withdrawalId), "the withdrawal stays pending");

    vm.prank(RELAYER);
    portal.withdraw(args);
    assertEq(burner.counter(), 10, "an honest relay runs the call");
  }

  function test_WhenThePortalIsFrozen_ThenTheFallbackPaysThePostFreezeRecipient() external {
    CallExecutor.UserPayload memory p =
      _payload(address(vault), _deposit(10e18), 10e18, _oneCheck(address(vault), L1_RECIPIENT, 10e18));
    p.deadline = block.timestamp - 1;
    vm.mockCall(address(portal), abi.encodeWithSignature("$frozen()"), abi.encode(true));
    _withdraw(p);

    assertEq(underlying.balanceOf(POST_FREEZE_RECIPIENT), AMOUNT - FALLBACK_RELAYER_TIP);
    assertEq(inbox.callCount(), inboxBefore);
  }

  function test_WhenSomeoneElseCallsExecute_ThenItReverts() external {
    vm.expectRevert(CallExecutor.CallExecutor__UnauthorizedCaller.selector);
    executor.execute(IExecutor.Flow.Withdrawal, 1, "", "");
  }

  function test_WhenSomeoneElseCallsRunCall_ThenItReverts() external {
    CallExecutor.UserPayload memory p =
      _payload(address(vault), _deposit(10e18), 10e18, _oneCheck(address(vault), L1_RECIPIENT, 10e18));
    vm.expectRevert(CallExecutor.CallExecutor__OnlySelf.selector);
    executor.runCall(p);
  }
}

contract CallExecutorFundingCutTest is CallExecutorHelpers {
  uint256 internal constant AMOUNT = 1000e18;
  uint256 internal constant CUT = 1e18;

  CallExecutor internal executor;
  AiCallVault internal vault;
  uint256 internal inboxBefore;

  function setUp() public override {
    fpcFundingCut = CUT;
    super.setUp();
    _initialize();
    _registerSigner();
    executor = new CallExecutor(IOxidePortal(address(portal)));
    vault = new AiCallVault(address(underlying));
    underlying.mint(address(portal), 100 * AMOUNT);
  }

  function _withdraw(uint256 _spend) internal {
    CallExecutor.UserPayload memory p = _payload(
      address(vault),
      abi.encodeCall(vault.deposit, (_spend, L1_RECIPIENT)),
      _spend,
      _oneCheck(address(vault), L1_RECIPIENT, _spend)
    );
    IOxidePortal.WithdrawArgs memory args = _callWithdrawArgs(portal, address(executor), AMOUNT, abi.encode(p));
    inboxBefore = inbox.callCount();
    vm.prank(RELAYER);
    portal.withdraw(args);
  }

  function test_WhenTheLeftoverIsAtMostTheFundingCut_ThenTheL1FallbackRecipientGetsIt() external {
    uint256 executorAmount = AMOUNT - CUT;
    _withdraw(executorAmount - RELAYER_TIP - CUT);

    assertEq(underlying.balanceOf(POST_FREEZE_RECIPIENT), CUT, "the dust goes to the L1 fallback recipient");
    assertEq(inbox.callCount(), inboxBefore, "the dust is not redeposited");
    assertEq(underlying.balanceOf(address(executor)), 0, "the executor holds nothing");
  }

  function test_WhenTheLeftoverExceedsTheFundingCut_ThenItIsRedepositedLessTheCut() external {
    uint256 executorAmount = AMOUNT - CUT;
    uint256 fpcBefore = underlying.balanceOf(FPC_FUNDER);
    _withdraw(executorAmount - RELAYER_TIP - 10e18);

    assertEq(inbox.callCount(), inboxBefore + 1, "the leftover is redeposited");
    assertEq(underlying.balanceOf(FPC_FUNDER), fpcBefore + 2 * CUT, "the withdrawal and the redeposit each pay the cut");
    assertEq(underlying.balanceOf(POST_FREEZE_RECIPIENT), 0);
  }
}

contract CallExecutorRouterTest is CallExecutorHelpers {
  uint256 internal constant AMOUNT = 1000e18;
  uint256 internal constant SPEND = AMOUNT - RELAYER_TIP;
  uint256 internal constant SWAP_RATE = 99e16;

  CallExecutor internal executor;
  AiCallMockRouter internal router;
  AiCallToken internal usdc;

  function setUp() public override {
    super.setUp();
    _initialize();
    _registerSigner();
    executor = new CallExecutor(IOxidePortal(address(portal)));
    usdc = new AiCallToken();
    router = new AiCallMockRouter();
    router.setRate(address(usdc), SWAP_RATE);
    usdc.mint(address(router), 10 * AMOUNT);
    underlying.mint(address(portal), 100 * AMOUNT);
  }

  function _swap(uint256 _minOut) internal {
    address[] memory path = new address[](2);
    path[0] = address(underlying);
    path[1] = address(usdc);
    bytes memory callData =
      abi.encodeCall(router.swapExactTokensForTokens, (SPEND, 0, path, L1_RECIPIENT, block.timestamp + 1 hours));
    CallExecutor.UserPayload memory p =
      _payload(address(router), callData, SPEND, _oneCheck(address(usdc), L1_RECIPIENT, _minOut));
    vm.prank(RELAYER);
    portal.withdraw(_callWithdrawArgs(portal, address(executor), AMOUNT, abi.encode(p)));
  }

  function test_WhenTheRouterPaysTheRecipient_ThenTheSwapSettles() external {
    _swap(SPEND * SWAP_RATE / 1e18);

    assertEq(usdc.balanceOf(L1_RECIPIENT), SPEND * SWAP_RATE / 1e18, "the recipient gets the output");
    assertEq(underlying.balanceOf(RELAYER), RELAYER_TIP, "the relayer gets the tip");
    assertEq(underlying.balanceOf(address(executor)), 0, "the executor holds nothing");
    assertEq(underlying.allowance(address(executor), address(router)), 0, "the router keeps no allowance");
  }

  function test_WhenTheRouterPaysLessThanTheMinimum_ThenTheFundsFallBack() external {
    uint256 inboxBefore = inbox.callCount();
    _swap(SPEND * SWAP_RATE / 1e18 + 1);

    assertEq(usdc.balanceOf(L1_RECIPIENT), 0, "the swap is undone");
    assertEq(inbox.callCount(), inboxBefore + 1, "the funds fall back into the portal");
  }
}
