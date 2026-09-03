// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IUniversalRouter} from "@uniswap/universal-router/contracts/interfaces/IUniversalRouter.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {SwapEscrow} from "./SwapEscrow.sol";

/// @notice Permissionless deploy-and-execute entry point for `SwapEscrow` clones (salt 0, uniqueness from the args
///         blob). The user broadcasts `deploy(args)` as an L1 operation in the same L2 tx as the withdrawal; a
///         relayer later submits it through the `OperationExecutor`, so `msg.sender` is the executor, the tip lands
///         there and the executor's full-balance sweep plus `minPayout` check pays the relayer. Anyone (notably the
///         user) can instead call `deploy` directly and keep the tip — the self-execution escape hatch.
///
///         While the withdrawal is in flight the escrow is unfunded and `deploy` is a balance-gated no-op. That
///         no-op is load-bearing: the relayer's quote simulation then returns payout 0, its existing
///         `payout < minPayout` branch defers the operation as `unprofitable` without consuming retry attempts, and
///         it re-quotes every backoff until the funds land. No relayer changes needed.
///
///         Escrows can execute again if more DAI arrives after their first execution. The
///         broadcast reveals the escrow args before the withdrawal lands, so an observer can pre-fund and deploy the
///         clone. Reusing an already-deployed clone ensures that later withdrawal funding cannot be trapped by that
///         early deployment.
///
///         `deployEscrow` deploys a clone without executing it. A `deploy` that reverts on the escrow's slippage
///         minOut unwinds the clone as well, so an escrow whose swap can never succeed would have no code and its
///         recovery entry points could not be called. Deploying the clone is safe for anyone to do: the address
///         commits the args, and `execute` stays factory-gated.
contract SwapEscrowFactory {
  IERC20 public immutable DAI;
  address public immutable IMPLEMENTATION;

  event SwapEscrowExecuted(address indexed escrow, address tipRecipient);

  /// @dev Self-deploys the implementation so it is discoverable off-chain at this factory's nonce 1.
  constructor(
    IERC20 _dai,
    address _usdc,
    address _usdt,
    address _weth,
    IUniversalRouter _router,
    AggregatorV3Interface _ethUsdFeed
  ) {
    DAI = _dai;
    IMPLEMENTATION = address(new SwapEscrow(_dai, _usdc, _usdt, _weth, _router, _ethUsdFeed));
  }

  /// @notice Deploy (if needed) and execute the escrow committed to `_args`, paying its tip to the caller. A no-op
  ///         until the escrow's DAI balance is greater than the tip, so every execution performs a nonzero swap.
  function deploy(SwapEscrow.Args calldata _args) external returns (address escrow) {
    escrow = predictEscrowAddress(_args);

    uint256 balance = DAI.balanceOf(escrow);
    if (balance <= _args.relayerTip) {
      return escrow;
    }

    _cloneIfAbsent(escrow, _args);
    SwapEscrow(escrow).execute(msg.sender);
    emit SwapEscrowExecuted(escrow, msg.sender);
  }

  /// @notice Deploy the escrow committed to `_args` without executing it, so that `recoverERC20` / `recoverETH` can
  ///         be called on an escrow whose swap never succeeds. No balance gate, no swap, no tip. Idempotent.
  function deployEscrow(SwapEscrow.Args calldata _args) external returns (address escrow) {
    escrow = predictEscrowAddress(_args);
    _cloneIfAbsent(escrow, _args);
  }

  /// @notice The deterministic escrow address for `_args`, whether or not it is deployed.
  function predictEscrowAddress(SwapEscrow.Args calldata _args) public view returns (address) {
    return Clones.predictDeterministicAddressWithImmutableArgs(IMPLEMENTATION, abi.encode(_args), bytes32(0));
  }

  /// @dev An observer can trigger deployment but cannot choose the deployed code: CREATE2 commits this factory, the
  ///      fixed salt, and clone init code containing IMPLEMENTATION plus _args. Existing code at this predicted
  ///      address is therefore the canonical escrow for these exact route/recipient/recovery/tip/nonce values and is
  ///      safe to reuse.
  function _cloneIfAbsent(address _escrow, SwapEscrow.Args calldata _args) private {
    if (_escrow.code.length == 0) {
      Clones.cloneDeterministicWithImmutableArgs(IMPLEMENTATION, abi.encode(_args), bytes32(0));
    }
  }
}
