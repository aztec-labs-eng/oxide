// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {ICurve3Pool} from "@periphery/interfaces/ICurve3Pool.sol";

contract MockPartialCurve3Pool is ICurve3Pool {
  using SafeERC20 for IERC20;

  address[3] internal $coins;

  function setCoins(address _coin0, address _coin1, address _coin2) external {
    $coins = [_coin0, _coin1, _coin2];
  }

  function coins(uint256 _i) external view returns (address) {
    return $coins[_i];
  }

  function exchange(int128 _i, int128 _j, uint256 _dx, uint256) external {
    uint256 pulled = _dx / 2;
    IERC20($coins[uint256(int256(_i))]).safeTransferFrom(msg.sender, address(this), pulled);
    IERC20($coins[uint256(int256(_j))]).safeTransfer(msg.sender, pulled);
  }
}
