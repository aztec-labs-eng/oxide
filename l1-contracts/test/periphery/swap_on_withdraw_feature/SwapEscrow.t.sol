// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {SwapEscrow} from "@periphery/swap_on_withdraw_feature/SwapEscrow.sol";
import {SwapEscrowTestBase} from "./SwapEscrowTestBase.sol";

/// @dev ETH-rejecting recipient for the ETH-route revert test.
contract NonPayableRecipient {}

contract SwapEscrowTest is SwapEscrowTestBase {
  uint256 internal constant SWAPPED = AMOUNT - TIP;

  function test_UsdcRouteIsOneThreePoolHopPaidToRecipient() external {
    address escrow = _fundAndDeploy(_args(0), AMOUNT);

    assertEq(router.callCount(), 0);
    assertEq(threePool.callCount(), 1);
    assertEq(threePool.lastI(), 0); // DAI
    assertEq(threePool.lastJ(), 1); // USDC
    assertEq(threePool.lastDx(), SWAPPED);
    assertEq(threePool.lastMinDy(), 0);
    assertEq(dai.balanceOf(address(threePool)), SWAPPED);
    assertEq(usdc.balanceOf(alice), (SWAPPED * USDC_RATE) / 1e18);
    assertEq(usdc.balanceOf(escrow), 0);
  }

  function test_UsdtRouteIsOneThreePoolHopPaidToRecipient() external {
    address escrow = _fundAndDeploy(_args(1), AMOUNT);

    assertEq(router.callCount(), 0);
    assertEq(threePool.callCount(), 1);
    assertEq(threePool.lastI(), 0); // DAI
    assertEq(threePool.lastJ(), 2); // USDT
    assertEq(threePool.lastDx(), SWAPPED);
    assertEq(usdt.balanceOf(alice), (SWAPPED * USDT_RATE) / 1e18);
    assertEq(usdt.balanceOf(escrow), 0);
  }

  function test_EthRouteSwapsThreePoolUsdcOnV3AndUnwrapsToRecipient() external {
    _fundAndDeploy(_args(2), AMOUNT);
    uint256 usdcAmount = (SWAPPED * USDC_RATE) / 1e18;

    assertEq(threePool.lastJ(), 1); // USDC
    assertEq(threePool.lastDx(), SWAPPED);
    assertEq(router.lastCommands(), abi.encodePacked(uint8(0x00), uint8(0x0c))); // V3_SWAP_EXACT_IN, UNWRAP_WETH
    assertEq(router.inputCount(), 2);
    (address v3Recipient, uint256 amountIn, uint256 minOut, bytes memory path, bool payerIsUser) =
      abi.decode(router.inputAt(0), (address, uint256, uint256, bytes, bool));
    assertEq(v3Recipient, address(2)); // ActionConstants.ADDRESS_THIS: the WETH stays in the router for the unwrap
    assertEq(amountIn, usdcAmount);
    assertEq(minOut, 0);
    assertEq(path, abi.encodePacked(address(usdc), uint24(500), weth));
    assertFalse(payerIsUser);
    // The v3 leg is funded by a direct transfer, so the whole 3pool output sits on the router.
    assertEq(usdc.balanceOf(address(router)), usdcAmount);

    (address unwrapRecipient, uint256 unwrapMin) = abi.decode(router.inputAt(1), (address, uint256));
    assertEq(unwrapRecipient, alice);
    assertEq(unwrapMin, 0);
    assertEq(alice.balance, (usdcAmount * WETH_RATE) / 1e18);
    assertEq(alice.balance, _ethOut(SWAPPED));
  }

  function test_OutputTokenAlreadyAtEscrowGoesToRecipient() external {
    SwapEscrow.Args memory args = _args(0);
    address escrow = factory.predictEscrowAddress(args);
    usdc.mint(escrow, 7e18);

    _fundAndDeploy(args, AMOUNT);

    assertEq(usdc.balanceOf(alice), (SWAPPED * USDC_RATE) / 1e18 + 7e18);
    assertEq(usdc.balanceOf(escrow), 0);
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
    assertEq(threePool.callCount(), 0);
    assertEq(router.callCount(), 0);
    assertEq(dai.balanceOf(relayer), 0);
    assertEq(dai.balanceOf(escrow), TIP);
    assertEq(usdc.balanceOf(alice), 0);
  }

  function test_BalanceOneWeiAboveTipSwapsAndPaysTip() external {
    address escrow = _fundAndDeploy(_args(0), TIP + 1);

    assertGt(escrow.code.length, 0);
    assertEq(threePool.callCount(), 1);
    assertEq(threePool.lastDx(), 1);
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
