// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Aztec Labs.
pragma solidity >=0.8.27;

import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {IV4Router} from "@uniswap/v4-periphery/src/interfaces/IV4Router.sol";
import {ActionConstants} from "@uniswap/v4-periphery/src/libraries/ActionConstants.sol";
import {Actions} from "@uniswap/v4-periphery/src/libraries/Actions.sol";

/// @title UniversalRouterLib
/// @notice Builds the per-command input blobs the Uniswap Universal Router expects, one function per command the
///         swap routes in this repo use.
library UniversalRouterLib {
  /// @notice Input for the `V3_SWAP_EXACT_IN` command.
  /// @dev Encodes `payerIsUser` false, so the router spends its own balance: send it the input token before
  ///      executing.
  /// @param _recipient Who receives the output. `ActionConstants.ADDRESS_THIS` leaves it in the router.
  /// @param _amountIn Amount of the first token in `_path` to sell.
  /// @param _amountOutMinimum Least output accepted.
  /// @param _path Packed v3 path: token, fee, token, and so on.
  /// @return The encoded input.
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

  /// @notice Input for the `UNWRAP_WETH` command.
  /// @param _recipient Who receives the ETH. `ActionConstants.ADDRESS_THIS` leaves it in the router.
  /// @param _amountMinimum Least WETH the router must hold, or the command reverts.
  /// @return The encoded input.
  function unwrapWethInput(address _recipient, uint256 _amountMinimum) internal pure returns (bytes memory) {
    return abi.encode(_recipient, _amountMinimum);
  }

  /// @notice Input for the `V4_SWAP` command: settle the router's whole balance of `_currencyIn`, swap it through
  ///         one pool, and take the output.
  /// @dev Orders the two currencies into the pool key itself, so a caller passes them the way the swap reads rather
  ///      than the way the pool stores them. `address(0)` is native ETH.
  /// @param _currencyIn Token sold.
  /// @param _currencyOut Token bought.
  /// @param _amountOutMinimum Least output accepted.
  /// @param _fee Fee tier of the pool.
  /// @param _tickSpacing Tick spacing of the pool.
  /// @param _hooks Hooks contract of the pool.
  /// @return The encoded input.
  function v4SwapAllInput(
    address _currencyIn,
    address _currencyOut,
    uint128 _amountOutMinimum,
    uint24 _fee,
    int24 _tickSpacing,
    address _hooks
  ) internal pure returns (bytes memory) {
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
        amountOutMinimum: _amountOutMinimum,
        hookData: ""
      })
    );
    params[2] = abi.encode(Currency.wrap(_currencyOut), uint256(_amountOutMinimum));
    return abi.encode(actions, params);
  }
}
