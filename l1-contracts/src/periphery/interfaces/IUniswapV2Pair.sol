// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

interface IUniswapV2Pair {
  function getReserves() external view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast);

  function swap(uint256 _amount0Out, uint256 _amount1Out, address _to, bytes calldata _data) external;
}
