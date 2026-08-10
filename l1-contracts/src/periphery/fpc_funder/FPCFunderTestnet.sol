// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Aztec Labs.
pragma solidity >=0.8.27;

import {IRegistry} from "@aztec/governance/interfaces/IRegistry.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {Commands} from "@uniswap/universal-router/contracts/libraries/Commands.sol";
import {IUniversalRouter} from "@uniswap/universal-router/contracts/interfaces/IUniversalRouter.sol";
import {FPCFunder} from "./FPCFunder.sol";
import {UniversalRouterLib} from "./UniversalRouterLib.sol";

/// @notice Testnet FPC funder: one Uniswap v4 pool from the portal underlying to the fee asset, through the
///         UniversalRouter. The pool is per environment — each environment has its own token.
contract FPCFunderTestnet is FPCFunder {
  using SafeERC20 for IERC20;

  // Sepolia UniversalRouter — every test environment runs on Sepolia.
  IUniversalRouter internal constant UNISWAP_UNIVERSAL_ROUTER =
    IUniversalRouter(0xB0C89059d7190EDb17eFF19829cc009cEe923916);

  IERC20 public immutable TESTNET_TOKEN;

  // Key fields of the underlying / fee-asset v4 pool; every environment's pool is created with this same key.
  uint24 internal constant POOL_FEE = 2500;
  int24 internal constant POOL_TICK_SPACING = 25;
  address internal constant POOL_HOOKS = address(0);

  constructor(IRegistry _registry, uint256 _rollupVersion, bytes32 _l2Beneficiary, IERC20 _testnetToken)
    FPCFunder(_registry, _rollupVersion, _l2Beneficiary)
  {
    TESTNET_TOKEN = _testnetToken;
  }

  function _token() internal view override returns (IERC20) {
    return TESTNET_TOKEN;
  }

  function _swapToFeeAsset(uint256 _amountIn) internal override {
    TESTNET_TOKEN.safeTransfer(address(UNISWAP_UNIVERSAL_ROUTER), _amountIn);
    bytes[] memory inputs = new bytes[](1);
    inputs[0] = UniversalRouterLib.v4SwapAllInput(
      address(TESTNET_TOKEN), address(FEE_ASSET), POOL_FEE, POOL_TICK_SPACING, POOL_HOOKS
    );
    UNISWAP_UNIVERSAL_ROUTER.execute(abi.encodePacked(uint8(Commands.V4_SWAP)), inputs, block.timestamp);
  }
}
