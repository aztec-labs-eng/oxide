// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {IMakerPsm} from "@periphery/interfaces/IMakerPsm.sol";
import {Errors} from "@periphery/Errors.sol";
import {CoreAdapter} from "@periphery/adapters/CoreAdapter.sol";

contract MakerPsmAdapter is CoreAdapter {
  using SafeERC20 for IERC20;

  function psmBuyGem(IMakerPsm _psm, IERC20 _tokenIn, uint256 _amountIn, uint256 _minOut, address _recipient) external {
    require(_recipient != address(0), Errors.CoreAdapter__ZeroRecipient());
    uint256 amountIn = _resolveAmount(_tokenIn, _amountIn);
    uint256 gemAmt = (amountIn * 1e18) / (_psm.to18ConversionFactor() * (1e18 + _psm.tout()));
    require(gemAmt >= _minOut, Errors.MakerPsmAdapter__InsufficientOutput(gemAmt, _minOut));

    _tokenIn.forceApprove(address(_psm), amountIn);
    _psm.buyGem(_recipient, gemAmt);
  }
}
