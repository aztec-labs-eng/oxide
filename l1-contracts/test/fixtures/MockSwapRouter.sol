// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IFPCFunder} from "@periphery/interfaces/IFPCFunder.sol";

/// @notice UniversalRouter stand-in for e2e: pays its whole fee-asset balance to the calling funder, whatever the
///         route encoding says. Reads the asset off the caller so it carries no state and can be etched at the
///         funder's pinned router address.
contract MockSwapRouter {
  function execute(bytes calldata, bytes[] calldata, uint256) external payable {
    IERC20 feeAsset = IFPCFunder(msg.sender).FEE_ASSET();
    feeAsset.transfer(msg.sender, feeAsset.balanceOf(address(this)));
  }
}
