// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {IExecutor} from "@core/interfaces/IExecutor.sol";

contract MockPayoutExecutor is IExecutor {
  using SafeERC20 for IERC20;

  IERC20 public immutable ASSET;

  constructor(IERC20 _asset) {
    ASSET = _asset;
  }

  function execute(IExecutor.Flow, uint256 _amount, bytes calldata _userPayload, bytes calldata _relayerPayload)
    external
  {
    (address recipient, uint256 relayerTip) = abi.decode(_userPayload, (address, uint256));
    ASSET.safeTransfer(recipient, _amount - relayerTip);
    if (relayerTip > 0) {
      ASSET.safeTransfer(address(bytes20(_relayerPayload)), relayerTip);
    }
  }
}
