// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {SwapEscrow} from "@periphery/swap_on_withdraw_feature/SwapEscrow.sol";
import {SwapEscrowTestBase} from "./SwapEscrowTestBase.sol";

/// @dev ETH-rejecting recipient for the ETH-route revert test.
contract NonPayableRecipient {}

/// @notice Route dispatch of `SwapEscrow.execute`: the exact UniversalRouter encoding per route (asserted against
///         the mock's recording), the balance-exactly-tip edge, and the ETH-route recipient assumption.
contract SwapEscrowTest is SwapEscrowTestBase {
  uint256 internal constant SWAPPED = AMOUNT - TIP;

  function test_UsdcRoutePaysRecipientDirectlyFromRouter() external {
    _fundAndDeploy(_args(0), AMOUNT);

    assertEq(router.lastCommands(), abi.encodePacked(uint8(0x00))); // V3_SWAP_EXACT_IN
    assertEq(router.inputCount(), 1);
    (address v3Recipient, uint256 amountIn, uint256 minOut, bytes memory path, bool payerIsUser) =
      abi.decode(router.inputAt(0), (address, uint256, uint256, bytes, bool));
    assertEq(v3Recipient, alice);
    assertEq(amountIn, SWAPPED);
    assertEq(minOut, 0);
    assertEq(path, abi.encodePacked(address(dai), uint24(100), address(usdc)));
    assertFalse(payerIsUser);

    // The swap leg is funded by a direct transfer, so the whole input sits on the router.
    assertEq(dai.balanceOf(address(router)), SWAPPED);
    assertEq(usdc.balanceOf(alice), (SWAPPED * USDC_RATE) / 1e18);
  }

  function test_UsdtRouteHopsThroughUsdc() external {
    _fundAndDeploy(_args(1), AMOUNT);

    assertEq(router.lastCommands(), abi.encodePacked(uint8(0x00)));
    (address v3Recipient,,, bytes memory path,) =
      abi.decode(router.inputAt(0), (address, uint256, uint256, bytes, bool));
    assertEq(v3Recipient, alice);
    assertEq(path, abi.encodePacked(address(dai), uint24(100), address(usdc), uint24(100), address(usdt)));

    assertEq(usdt.balanceOf(alice), (SWAPPED * USDT_RATE) / 1e18);
  }

  function test_EthRouteUnwrapsToRecipient() external {
    _fundAndDeploy(_args(2), AMOUNT);

    assertEq(router.lastCommands(), abi.encodePacked(uint8(0x00), uint8(0x0c))); // V3_SWAP_EXACT_IN, UNWRAP_WETH
    assertEq(router.inputCount(), 2);
    (address v3Recipient,,, bytes memory path,) =
      abi.decode(router.inputAt(0), (address, uint256, uint256, bytes, bool));
    assertEq(v3Recipient, address(2)); // ActionConstants.ADDRESS_THIS: the WETH stays in the router for the unwrap
    assertEq(path, abi.encodePacked(address(dai), uint24(100), address(usdc), uint24(500), weth));

    (address unwrapRecipient, uint256 unwrapMin) = abi.decode(router.inputAt(1), (address, uint256));
    assertEq(unwrapRecipient, alice);
    assertEq(unwrapMin, 0);
    assertEq(alice.balance, (SWAPPED * WETH_RATE) / 1e18);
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
