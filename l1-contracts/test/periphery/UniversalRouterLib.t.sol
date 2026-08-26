// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {IV4Router} from "@uniswap/v4-periphery/src/interfaces/IV4Router.sol";
import {UniversalRouterLib} from "@periphery/fpc_funder/UniversalRouterLib.sol";

/// @notice DepositRouter-key ordering of `v4SwapAllInput`. `FPCFunderDAI` only reaches the `zeroForOne` case — its v4 leg
///         always sends native ETH, which sorts below every fee asset — so both cases are covered here instead.
contract UniversalRouterLibTest is Test {
  address internal constant CURRENCY_OUT = address(0x2222);
  uint24 internal constant POOL_FEE = 2500;
  int24 internal constant POOL_TICK_SPACING = 25;

  function test_GivenCurrencyInBelowOut_ThenKeyKeepsOrder() external pure {
    _assertOrdering(address(0x1111), true);
  }

  function test_GivenCurrencyInAboveOut_ThenKeyFlipsOrder() external pure {
    _assertOrdering(address(0x3333), false);
  }

  function _assertOrdering(address _currencyIn, bool _zeroForOne) internal pure {
    bytes memory input =
      UniversalRouterLib.v4SwapAllInput(_currencyIn, CURRENCY_OUT, POOL_FEE, POOL_TICK_SPACING, address(0));
    (, bytes[] memory params) = abi.decode(input, (bytes, bytes[]));
    IV4Router.ExactInputSingleParams memory swapParams = abi.decode(params[1], (IV4Router.ExactInputSingleParams));

    assertEq(Currency.unwrap(swapParams.poolKey.currency0), _zeroForOne ? _currencyIn : CURRENCY_OUT);
    assertEq(Currency.unwrap(swapParams.poolKey.currency1), _zeroForOne ? CURRENCY_OUT : _currencyIn);
    assertEq(swapParams.zeroForOne, _zeroForOne);
  }
}
