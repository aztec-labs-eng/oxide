// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Errors} from "@periphery/Errors.sol";
import {SwapEscrow} from "@periphery/swap_on_withdraw_feature/SwapEscrow.sol";
import {SwapEscrowTestBase} from "./SwapEscrowTestBase.sol";

/// @dev ETH-rejecting recipient for the ETH-route revert test.
contract NonPayableRecipient {}

/// @notice Route dispatch of `SwapEscrow.execute`: the exact UniversalRouter encoding per route (asserted against
///         the mock's recording), the per-route minOuts and the feed checks behind the ETH minOut, the
///         balance-exactly-tip edge, and the signature-gated recovery of funds a route cannot deliver.
contract SwapEscrowTest is SwapEscrowTestBase {
  uint256 internal constant SWAPPED = AMOUNT - TIP;
  /// @dev 99% of 2475 DAI in 6-decimal stable units.
  uint256 internal constant STABLE_MIN_OUT = 2_450_250_000;
  /// @dev 98% of 2475 USD at 2500 USD/ETH, in wei.
  uint256 internal constant ETH_MIN_OUT = 970_200_000_000_000_000;
  /// @dev Mock rate at which the stable output equals `STABLE_MIN_OUT` exactly (mock tokens are 18-decimal).
  uint256 internal constant STABLE_MIN_OUT_RATE = 99e4;

  bytes32 internal constant RECOVERY_NONCE = keccak256("recovery-nonce");
  address internal target = makeAddr("recovery-target");

  function test_UsdcRoutePaysRecipientDirectlyFromRouter() external {
    _fundAndDeploy(_args(0), AMOUNT);

    assertEq(router.lastCommands(), abi.encodePacked(uint8(0x00))); // V3_SWAP_EXACT_IN
    assertEq(router.inputCount(), 1);
    (address v3Recipient, uint256 amountIn, uint256 minOut, bytes memory path, bool payerIsUser) =
      abi.decode(router.inputAt(0), (address, uint256, uint256, bytes, bool));
    assertEq(v3Recipient, alice);
    assertEq(amountIn, SWAPPED);
    assertEq(minOut, STABLE_MIN_OUT);
    assertEq(path, abi.encodePacked(address(dai), uint24(100), address(usdc)));
    assertFalse(payerIsUser);

    // The swap leg is funded by a direct transfer, so the whole input sits on the router.
    assertEq(dai.balanceOf(address(router)), SWAPPED);
    assertEq(usdc.balanceOf(alice), (SWAPPED * USDC_RATE) / 1e18);
  }

  function test_UsdtRouteHopsThroughUsdc() external {
    _fundAndDeploy(_args(1), AMOUNT);

    assertEq(router.lastCommands(), abi.encodePacked(uint8(0x00)));
    (address v3Recipient,, uint256 minOut, bytes memory path,) =
      abi.decode(router.inputAt(0), (address, uint256, uint256, bytes, bool));
    assertEq(v3Recipient, alice);
    assertEq(minOut, STABLE_MIN_OUT);
    assertEq(path, abi.encodePacked(address(dai), uint24(100), address(usdc), uint24(100), address(usdt)));

    assertEq(usdt.balanceOf(alice), (SWAPPED * USDT_RATE) / 1e18);
  }

  function test_EthRouteUnwrapsToRecipient() external {
    _fundAndDeploy(_args(2), AMOUNT);

    assertEq(router.lastCommands(), abi.encodePacked(uint8(0x00), uint8(0x0c))); // V3_SWAP_EXACT_IN, UNWRAP_WETH
    assertEq(router.inputCount(), 2);
    (address v3Recipient,, uint256 minOut, bytes memory path,) =
      abi.decode(router.inputAt(0), (address, uint256, uint256, bytes, bool));
    assertEq(v3Recipient, address(2)); // ActionConstants.ADDRESS_THIS: the WETH stays in the router for the unwrap
    assertEq(minOut, ETH_MIN_OUT);
    assertEq(path, abi.encodePacked(address(dai), uint24(100), address(usdc), uint24(500), weth));

    (address unwrapRecipient, uint256 unwrapMin) = abi.decode(router.inputAt(1), (address, uint256));
    assertEq(unwrapRecipient, alice);
    assertEq(unwrapMin, ETH_MIN_OUT);
    assertEq(alice.balance, (SWAPPED * WETH_RATE) / 1e18);
  }

  // --- MinOuts ---

  function test_StableOutputExactlyAtMinOutSwaps() external {
    router.setRate(address(usdc), STABLE_MIN_OUT_RATE);
    _fundAndDeploy(_args(0), AMOUNT);

    assertEq(usdc.balanceOf(alice), STABLE_MIN_OUT);
    assertEq(dai.balanceOf(relayer), TIP);
  }

  function test_StableOutputOneUnitBelowMinOutReverts() external {
    router.setRate(address(usdc), STABLE_MIN_OUT_RATE - 1);
    SwapEscrow.Args memory args = _args(0);
    dai.mint(factory.predictEscrowAddress(args), AMOUNT);

    vm.prank(relayer);
    vm.expectRevert("MockUniversalRouter: too little received");
    factory.deploy(args);
  }

  /// @dev The OX-1509 shape: a front-run collapses the pool price; the escrow now rejects the swap instead of handing
  ///      the input to the sandwicher. The revert unwinds the clone, nothing moves and no tip is paid.
  function test_StableMinOutMissRevertsAndLeavesFundsInPlace() external {
    router.setRate(address(usdc), 5e5);
    SwapEscrow.Args memory args = _args(0);
    address escrow = factory.predictEscrowAddress(args);
    dai.mint(escrow, AMOUNT);

    vm.prank(relayer);
    vm.expectRevert("MockUniversalRouter: too little received");
    factory.deploy(args);

    assertEq(escrow.code.length, 0);
    assertEq(dai.balanceOf(escrow), AMOUNT);
    assertEq(dai.balanceOf(relayer), 0);
    assertEq(usdc.balanceOf(alice), 0);
  }

  function test_UsdtMinOutMissReverts() external {
    router.setRate(address(usdt), 5e5);
    SwapEscrow.Args memory args = _args(1);
    dai.mint(factory.predictEscrowAddress(args), AMOUNT);

    vm.prank(relayer);
    vm.expectRevert("MockUniversalRouter: too little received");
    factory.deploy(args);
  }

  function test_EthMinOutMissRevertsAndLeavesFundsInPlace() external {
    router.setRate(weth, 3e14);
    SwapEscrow.Args memory args = _args(2);
    address escrow = factory.predictEscrowAddress(args);
    dai.mint(escrow, AMOUNT);

    vm.prank(relayer);
    vm.expectRevert("MockUniversalRouter: too little received");
    factory.deploy(args);

    assertEq(escrow.code.length, 0);
    assertEq(dai.balanceOf(escrow), AMOUNT);
    assertEq(alice.balance, 0);
  }

  function test_EthMinOutTracksFeedAnswer() external {
    // At 5000 USD/ETH the same DAI buys half the ETH, so the minOut halves and the unchanged mock rate clears it.
    ethUsdFeed.setAnswer(5000e8);
    _fundAndDeploy(_args(2), AMOUNT);

    (,, uint256 minOut,,) = abi.decode(router.inputAt(0), (address, uint256, uint256, bytes, bool));
    assertEq(minOut, ETH_MIN_OUT / 2);
  }

  function test_EthRouteAcceptsAnswerExactlyAtMaxAge() external {
    vm.warp(10 days);
    ethUsdFeed.setUpdatedAt(block.timestamp - implementation.MAX_PRICE_AGE());
    _fundAndDeploy(_args(2), AMOUNT);

    assertEq(alice.balance, (SWAPPED * WETH_RATE) / 1e18);
  }

  function test_EthRouteRevertsOnStaleFeed() external {
    vm.warp(10 days);
    uint256 updatedAt = block.timestamp - implementation.MAX_PRICE_AGE() - 1;
    ethUsdFeed.setUpdatedAt(updatedAt);
    SwapEscrow.Args memory args = _args(2);
    dai.mint(factory.predictEscrowAddress(args), AMOUNT);

    vm.prank(relayer);
    vm.expectRevert(abi.encodeWithSelector(Errors.EthUsdMinOut__StalePrice.selector, updatedAt));
    factory.deploy(args);
  }

  function test_EthRouteRevertsOnZeroAnswer() external {
    ethUsdFeed.setAnswer(0);
    SwapEscrow.Args memory args = _args(2);
    dai.mint(factory.predictEscrowAddress(args), AMOUNT);

    vm.prank(relayer);
    vm.expectRevert(abi.encodeWithSelector(Errors.EthUsdMinOut__InvalidPrice.selector, int256(0)));
    factory.deploy(args);
  }

  function test_EthRouteRevertsOnNegativeAnswer() external {
    ethUsdFeed.setAnswer(-1);
    SwapEscrow.Args memory args = _args(2);
    dai.mint(factory.predictEscrowAddress(args), AMOUNT);

    vm.prank(relayer);
    vm.expectRevert(abi.encodeWithSelector(Errors.EthUsdMinOut__InvalidPrice.selector, int256(-1)));
    factory.deploy(args);
  }

  function test_StableRoutesIgnoreTheFeed() external {
    ethUsdFeed.setAnswer(0);
    vm.warp(10 days);
    ethUsdFeed.setUpdatedAt(1);

    _fundAndDeploy(_args(0), AMOUNT);
    assertEq(usdc.balanceOf(alice), (SWAPPED * USDC_RATE) / 1e18);

    SwapEscrow.Args memory usdtArgs = _args(1);
    usdtArgs.nonce = keccak256("usdt-nonce");
    _fundAndDeploy(usdtArgs, AMOUNT);
    assertEq(usdt.balanceOf(alice), (SWAPPED * USDT_RATE) / 1e18);
  }

  // --- Recovery ---

  /// @dev The full escape path after a persistent minOut miss: the reverted `deploy` left no clone, anyone deploys
  ///      the clone through `deployEscrow`, and the recovery key moves the whole balance to a signed target.
  function test_MinOutMissThenSignedRecoveryMovesFullBalance() external {
    router.setRate(address(usdc), 5e5);
    SwapEscrow.Args memory args = _args(0);
    address escrow = factory.predictEscrowAddress(args);
    dai.mint(escrow, AMOUNT);

    vm.prank(relayer);
    vm.expectRevert("MockUniversalRouter: too little received");
    factory.deploy(args);
    assertEq(escrow.code.length, 0);

    vm.prank(makeAddr("anyone"));
    assertEq(factory.deployEscrow(args), escrow);
    assertGt(escrow.code.length, 0);

    bytes memory signature = _signRecoverERC20(escrow, target, address(dai), RECOVERY_NONCE);
    vm.prank(makeAddr("anyone"));
    SwapEscrow(escrow).recoverERC20(signature, target, address(dai), RECOVERY_NONCE);

    assertEq(dai.balanceOf(target), AMOUNT);
    assertEq(dai.balanceOf(escrow), 0);
    assertTrue(SwapEscrow(escrow).usedNonces(RECOVERY_NONCE));
  }

  function test_RecoverERC20RejectsReplayedNonce() external {
    address escrow = _deployedEscrowWithDai(AMOUNT);
    bytes memory signature = _signRecoverERC20(escrow, target, address(dai), RECOVERY_NONCE);
    SwapEscrow(escrow).recoverERC20(signature, target, address(dai), RECOVERY_NONCE);

    dai.mint(escrow, AMOUNT);
    vm.expectRevert(SwapEscrow.SwapEscrow__NonceAlreadyUsed.selector);
    SwapEscrow(escrow).recoverERC20(signature, target, address(dai), RECOVERY_NONCE);
  }

  function test_RecoverERC20RejectsWrongSigner() external {
    address escrow = _deployedEscrowWithDai(AMOUNT);
    (, uint256 malloryKey) = makeAddrAndKey("mallory");
    bytes memory signature =
      _sign(malloryKey, keccak256(abi.encode(escrow, block.chainid, target, address(dai), RECOVERY_NONCE)));

    vm.expectRevert(SwapEscrow.SwapEscrow__InvalidSignature.selector);
    SwapEscrow(escrow).recoverERC20(signature, target, address(dai), RECOVERY_NONCE);
  }

  function test_RecoverERC20RejectsSignatureForAnotherTarget() external {
    address escrow = _deployedEscrowWithDai(AMOUNT);
    bytes memory signature = _signRecoverERC20(escrow, target, address(dai), RECOVERY_NONCE);

    vm.expectRevert(SwapEscrow.SwapEscrow__InvalidSignature.selector);
    SwapEscrow(escrow).recoverERC20(signature, makeAddr("thief"), address(dai), RECOVERY_NONCE);
  }

  function test_RecoverERC20RevertsOnEmptyBalance() external {
    address escrow = _deployedEscrowWithDai(0);
    bytes memory signature = _signRecoverERC20(escrow, target, address(dai), RECOVERY_NONCE);

    vm.expectRevert(SwapEscrow.SwapEscrow__EmptyBalance.selector);
    SwapEscrow(escrow).recoverERC20(signature, target, address(dai), RECOVERY_NONCE);
  }

  function test_RecoverETHSendsBalanceToTarget() external {
    address escrow = _deployedEscrowWithDai(0);
    vm.deal(escrow, 1 ether);

    bytes memory signature = _signRecoverETH(escrow, target, RECOVERY_NONCE);
    SwapEscrow(escrow).recoverETH(signature, target, RECOVERY_NONCE);

    assertEq(target.balance, 1 ether);
    assertEq(escrow.balance, 0);
    assertTrue(SwapEscrow(escrow).usedNonces(RECOVERY_NONCE));
  }

  function test_RecoverETHRejectsErc20Digest() external {
    address escrow = _deployedEscrowWithDai(0);
    vm.deal(escrow, 1 ether);
    bytes memory signature = _signRecoverERC20(escrow, target, address(dai), RECOVERY_NONCE);

    vm.expectRevert(SwapEscrow.SwapEscrow__InvalidSignature.selector);
    SwapEscrow(escrow).recoverETH(signature, target, RECOVERY_NONCE);
  }

  function test_RecoverETHRevertsWhenTargetRejectsEth() external {
    address escrow = _deployedEscrowWithDai(0);
    vm.deal(escrow, 1 ether);
    address rejecting = address(new NonPayableRecipient());
    bytes memory signature = _signRecoverETH(escrow, rejecting, RECOVERY_NONCE);

    vm.expectRevert(SwapEscrow.SwapEscrow__EthTransferFailed.selector);
    SwapEscrow(escrow).recoverETH(signature, rejecting, RECOVERY_NONCE);
  }

  function test_RecoveryNonceIsSharedAcrossTokenAndEth() external {
    address escrow = _deployedEscrowWithDai(AMOUNT);
    vm.deal(escrow, 1 ether);
    SwapEscrow(escrow).recoverETH(_signRecoverETH(escrow, target, RECOVERY_NONCE), target, RECOVERY_NONCE);

    bytes memory signature = _signRecoverERC20(escrow, target, address(dai), RECOVERY_NONCE);
    vm.expectRevert(SwapEscrow.SwapEscrow__NonceAlreadyUsed.selector);
    SwapEscrow(escrow).recoverERC20(signature, target, address(dai), RECOVERY_NONCE);
  }

  /// @dev A clone deployed through `deployEscrow` (no execution) holding `_daiBalance`.
  function _deployedEscrowWithDai(uint256 _daiBalance) internal returns (address escrow) {
    escrow = factory.deployEscrow(_args(0));
    if (_daiBalance > 0) {
      dai.mint(escrow, _daiBalance);
    }
  }

  function test_UnknownRouteReverts() external {
    SwapEscrow.Args memory args = _args(3);
    dai.mint(factory.predictEscrowAddress(args), AMOUNT);
    vm.expectRevert(abi.encodeWithSelector(SwapEscrow.SwapEscrow__UnknownRoute.selector, 3));
    factory.deploy(args);
  }

  function test_BalanceExactlyTipDeployIsNoOp() external {
    SwapEscrow.Args memory args = _args(0);
    address escrow = _fundAndDeploy(args, TIP);

    assertEq(escrow, factory.predictEscrowAddress(args));
    assertEq(escrow.code.length, 0);
    assertEq(router.callCount(), 0);
    assertEq(dai.balanceOf(relayer), 0);
    assertEq(dai.balanceOf(escrow), TIP);
    assertEq(usdc.balanceOf(alice), 0);
  }

  function test_BalanceOneWeiAboveTipSwapsAndPaysTip() external {
    address escrow = _fundAndDeploy(_args(0), TIP + 1);

    assertGt(escrow.code.length, 0);
    assertEq(router.callCount(), 1);
    (, uint256 amountIn,,,) = abi.decode(router.inputAt(0), (address, uint256, uint256, bytes, bool));
    assertEq(amountIn, 1);
    assertEq(dai.balanceOf(relayer), TIP);
    assertEq(dai.balanceOf(escrow), 0);
    assertEq(usdc.balanceOf(alice), 0);
  }

  function test_EthRouteToNonPayableRecipientReverts() external {
    SwapEscrow.Args memory args = _args(2);
    args.recipient = address(new NonPayableRecipient());
    dai.mint(factory.predictEscrowAddress(args), AMOUNT);

    vm.expectRevert("MockUniversalRouter: ETH send failed");
    factory.deploy(args);
  }
}
