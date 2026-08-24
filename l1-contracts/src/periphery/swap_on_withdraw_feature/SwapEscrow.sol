// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IUniversalRouter} from "@uniswap/universal-router/contracts/interfaces/IUniversalRouter.sol";
import {Commands} from "@uniswap/universal-router/contracts/libraries/Commands.sol";
import {ActionConstants} from "@uniswap/v4-periphery/src/libraries/ActionConstants.sol";
import {UniversalRouterLib} from "@periphery/fpc_funder/UniversalRouterLib.sol";

/// @notice Escrow for the swap-on-withdraw feature: a user withdraws DAI from Oxide to this contract's
///         counterfactual address and gets USDC, USDT, or ETH on L1 instead. Each escrow is an ERC-1167 clone of a
///         single implementation with `Args` embedded in the clone's bytecode as immutable args (deployed by
///         `SwapEscrowFactory`), so the CREATE2 address commits to `(route, recipient, relayerTip, nonce)` and funds at
///         that address can only move per the user's intent.
///
///         Routes are hardcoded Uniswap v3 exact-in paths through the UniversalRouter, mirroring
///         `FPCFunderDAI._swapToFeeAsset` (fund the router with a direct transfer, `payerIsUser = false`). Pool
///         choices per researched mainnet TVL (Aug 2026): DAI/USDC 0.01% ~ $1.45M, USDC/USDT 0.01% ~ $35.5M,
///         USDC/WETH 0.05% ~ $97M. There is no direct DAI -> WETH hop because the DAI/WETH 0.05% pool is dead
///         (~$0.9M TVL); the ETH route goes through USDC instead.
///
///         Every swap runs with `amountOutMinimum = 0` and no oracle guard: withdrawal amounts are capped at
///         `TX_AMOUNT_CAP` (2583e18, `noir-projects/oxide_lib/src/constants.nr`), which is not sandwich-worthy in
///         the pinned pools.
///
///         The ETH route sends ETH to `recipient` with a plain call, so the recipient must be able to receive ETH.
///         A rejecting contract recipient makes `execute` revert until the withdrawal is self-executed — funds then
///         stay at the escrow; there is no better route for them.
contract SwapEscrow {
  using SafeERC20 for IERC20;

  /// @notice The per-escrow values baked into each clone's bytecode.
  struct Args {
    uint8 route;
    address recipient;
    uint256 relayerTip;
    bytes32 nonce;
  }

  error SwapEscrow__NotClone();
  error SwapEscrow__NotFactory();
  error SwapEscrow__UnknownRoute(uint8 route);

  uint8 public constant ROUTE_USDC = 0;
  uint8 public constant ROUTE_USDT = 1;
  uint8 public constant ROUTE_ETH = 2;

  uint24 internal constant DAI_USDC_POOL_FEE = 100;
  uint24 internal constant USDC_USDT_POOL_FEE = 100;
  uint24 internal constant USDC_WETH_POOL_FEE = 500;

  /// @dev Clones run this code via delegatecall, so `address(this)` only equals this on the bare implementation.
  address private immutable IMPLEMENTATION = address(this);
  address public immutable FACTORY;

  // Route addresses are constructor params (not hardcoded constants) so the anvil e2e can pass mocks; the mainnet
  // deploy script passes the canonical addresses.
  IERC20 public immutable DAI;
  address public immutable USDC;
  address public immutable USDT;
  address public immutable WETH;
  IUniversalRouter public immutable UNISWAP_UNIVERSAL_ROUTER;

  constructor(IERC20 _dai, address _usdc, address _usdt, address _weth, IUniversalRouter _router) {
    FACTORY = msg.sender;
    DAI = _dai;
    USDC = _usdc;
    USDT = _usdt;
    WETH = _weth;
    UNISWAP_UNIVERSAL_ROUTER = _router;
  }

  function route() external view returns (uint8) {
    return _args().route;
  }

  function recipient() external view returns (address) {
    return _args().recipient;
  }

  function relayerTip() external view returns (uint256) {
    return _args().relayerTip;
  }

  function nonce() external view returns (bytes32) {
    return _args().nonce;
  }

  /// @notice Swap the DAI balance above `relayerTip` along the committed route to the committed recipient, then pay
  ///         `relayerTip` to `_tipRecipient`. Factory-only: the factory's balance gate is what makes calling this safe,
  ///         and the factory passes its own caller as `_tipRecipient`.
  /// @dev The `amountIn > 0` guard keeps a balance-exactly-tip edge from bricking the tip sweep on a 0-amount
  ///      router call.
  function execute(address _tipRecipient) external {
    require(msg.sender == FACTORY, SwapEscrow__NotFactory());
    Args memory args = _args();

    uint256 amountIn = DAI.balanceOf(address(this)) - args.relayerTip;
    if (amountIn > 0) {
      _swap(args.route, args.recipient, amountIn);
    }
    DAI.safeTransfer(_tipRecipient, args.relayerTip);
  }

  function _swap(uint8 _route, address _recipient, uint256 _amountIn) private {
    DAI.safeTransfer(address(UNISWAP_UNIVERSAL_ROUTER), _amountIn);

    bytes memory commands;
    bytes[] memory inputs;
    if (_route == ROUTE_USDC) {
      commands = abi.encodePacked(uint8(Commands.V3_SWAP_EXACT_IN));
      inputs = new bytes[](1);
      inputs[0] = UniversalRouterLib.v3SwapExactInInput(
        _recipient, _amountIn, abi.encodePacked(address(DAI), DAI_USDC_POOL_FEE, USDC)
      );
    } else if (_route == ROUTE_USDT) {
      commands = abi.encodePacked(uint8(Commands.V3_SWAP_EXACT_IN));
      inputs = new bytes[](1);
      inputs[0] = UniversalRouterLib.v3SwapExactInInput(
        _recipient, _amountIn, abi.encodePacked(address(DAI), DAI_USDC_POOL_FEE, USDC, USDC_USDT_POOL_FEE, USDT)
      );
    } else if (_route == ROUTE_ETH) {
      commands = abi.encodePacked(uint8(Commands.V3_SWAP_EXACT_IN), uint8(Commands.UNWRAP_WETH));
      inputs = new bytes[](2);
      inputs[0] = UniversalRouterLib.v3SwapExactInInput(
        ActionConstants.ADDRESS_THIS,
        _amountIn,
        abi.encodePacked(address(DAI), DAI_USDC_POOL_FEE, USDC, USDC_WETH_POOL_FEE, WETH)
      );
      inputs[1] = UniversalRouterLib.unwrapWethInput(_recipient);
    } else {
      revert SwapEscrow__UnknownRoute(_route);
    }

    UNISWAP_UNIVERSAL_ROUTER.execute(commands, inputs, block.timestamp);
  }

  /// @dev Decode the clone's immutable args from its own bytecode. The bare implementation has none (and never
  ///      holds funds), so it reverts.
  function _args() private view returns (Args memory) {
    require(address(this) != IMPLEMENTATION, SwapEscrow__NotClone());
    return abi.decode(Clones.fetchCloneArgs(address(this)), (Args));
  }
}
