// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Aztec Labs.
pragma solidity >=0.8.27;

import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {IV4Router} from "@uniswap/v4-periphery/src/interfaces/IV4Router.sol";
import {ActionConstants} from "@uniswap/v4-periphery/src/libraries/ActionConstants.sol";
import {Actions} from "@uniswap/v4-periphery/src/libraries/Actions.sol";

/// @notice Builds UniversalRouter command inputs for the FPC funder routes.
library UniversalRouterLib {
  /// @notice `V3_SWAP_EXACT_IN` input. `_recipient` is a raw or sentinel address (`ActionConstants.MSG_SENDER` /
  ///         `ADDRESS_THIS`) the router maps at execution. The router reverts when the output is below
  ///         `_amountOutMinimum`.
  function v3SwapExactInInput(address _recipient, uint256 _amountIn, uint256 _amountOutMinimum, bytes memory _path)
    internal
    pure
    returns (bytes memory)
  {
    return abi.encode(
      _recipient,
      _amountIn,
      _amountOutMinimum,
      _path,
      /* payerIsUser */
      false
    );
  }

  /// @notice `UNWRAP_WETH` input unwrapping the router's whole WETH balance to `_recipient`. The router reverts when
  ///         that balance is below `_amountMinimum`.
  function unwrapWethInput(address _recipient, uint256 _amountMinimum) internal pure returns (bytes memory) {
    return abi.encode(_recipient, _amountMinimum);
  }

  /**
   * @notice `V4_SWAP` input swapping the router's whole `_currencyIn` balance into `_currencyOut` through the pool
   *         named by `_fee`/`_tickSpacing`/`_hooks`: settle the balance into the pool manager, swap the resulting
   *         credit (the open-delta `amountIn`), and take the output to the `execute` caller.
   */
  function v4SwapAllInput(address _currencyIn, address _currencyOut, uint24 _fee, int24 _tickSpacing, address _hooks)
    internal
    pure
    returns (bytes memory)
  {
    bool zeroForOne = _currencyIn < _currencyOut;
    PoolKey memory poolKey = PoolKey({
      currency0: Currency.wrap(zeroForOne ? _currencyIn : _currencyOut),
      currency1: Currency.wrap(zeroForOne ? _currencyOut : _currencyIn),
      fee: _fee,
      tickSpacing: _tickSpacing,
      hooks: IHooks(_hooks)
    });

    bytes memory actions =
      abi.encodePacked(uint8(Actions.SETTLE), uint8(Actions.SWAP_EXACT_IN_SINGLE), uint8(Actions.TAKE_ALL));
    bytes[] memory params = new bytes[](3);
    params[0] = abi.encode(
      Currency.wrap(_currencyIn),
      ActionConstants.CONTRACT_BALANCE,
      /* payerIsUser */
      false
    );
    params[1] = abi.encode(
      IV4Router.ExactInputSingleParams({
        poolKey: poolKey,
        zeroForOne: zeroForOne,
        amountIn: ActionConstants.OPEN_DELTA,
        amountOutMinimum: 0,
        hookData: ""
      })
    );
    params[2] = abi.encode(
      Currency.wrap(_currencyOut),
      /* minAmount */
      uint256(0)
    );
    return abi.encode(actions, params);
  }
}
