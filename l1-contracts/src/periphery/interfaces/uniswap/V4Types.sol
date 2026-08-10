// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @notice Minimal vendored Uniswap v4 types for the FPCFunder swap path. Field layout and action byte values must
///         match the UniversalRouter deployment the FPCFunder is constructed with (v4-periphery with per-hop
///         `minHopPriceX36` support). See engineering-design-docs/fpc_funding.md.
type Currency is address;

/// @notice Interface stub for v4 hook contracts; the FPCFunder only forwards hook addresses inside `PathKey`.
interface IHooks {}

/// @notice One hop after the first in a multi-hop route (v4-periphery `libraries/PathKey.sol`).
struct PathKey {
  Currency intermediateCurrency;
  uint24 fee;
  int24 tickSpacing;
  IHooks hooks;
  bytes hookData;
}

/// @notice Multi-hop exact-input swap payload (v4-periphery `interfaces/IV4Router.sol`).
struct ExactInputParams {
  Currency currencyIn;
  PathKey[] path;
  uint256[] minHopPriceX36;
  uint128 amountIn;
  uint128 amountOutMinimum;
}

/// @notice v4-periphery `libraries/Actions.sol` opcodes used by the FPCFunder.
library Actions {
  uint8 internal constant SWAP_EXACT_IN = 0x07;
  uint8 internal constant SETTLE_ALL = 0x0c;
  uint8 internal constant TAKE_ALL = 0x0f;
}

// universal-router `libraries/Commands.sol` command byte for a v4 swap.
uint8 constant COMMAND_V4_SWAP = 0x10;

/// @notice The deployed UniversalRouter entrypoint (universal-router `IUniversalRouter.sol`).
interface IUniversalRouter {
  error ExecutionFailed(uint256 commandIndex, bytes message);
  error TransactionDeadlinePassed();

  function execute(bytes calldata commands, bytes[] calldata inputs, uint256 deadline) external payable;
}
