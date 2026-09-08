// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IUniversalRouter} from "@uniswap/universal-router/contracts/interfaces/IUniversalRouter.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {ICurve3Pool} from "@periphery/interfaces/ICurve3Pool.sol";
import {SwapEscrow} from "./SwapEscrow.sol";

/// @title SwapEscrowFactory
/// @notice Deploys the swap escrows and drives them. A relayer calls `deployAndExecute` for an address a withdrawal
///         was sent to, and keeps the tip that escrow's args commit to.
/// @dev CREATE2 with salt zero over `abi.encode(SwapEscrow.Args)`, against the implementation this factory deploys
///      for itself. The args must be encoded exactly as {SwapEscrow} describes, or every predicted address moves.
contract SwapEscrowFactory {
  /// @notice Token every escrow is funded in.
  IERC20 public immutable DAI;
  /// @notice The escrow implementation every clone runs.
  address public immutable IMPLEMENTATION;

  /// @notice Emitted when an escrow swaps and pays out.
  /// @param escrow The escrow executed.
  /// @param tipRecipient Who was paid its relayer tip.
  event SwapEscrowExecuted(address indexed escrow, address tipRecipient);

  /// @param _dai Token every escrow is funded in.
  /// @param _usdc USDC token.
  /// @param _usdt USDT token.
  /// @param _weth WETH token.
  /// @param _router Uniswap Universal Router.
  /// @param _threePool Curve 3pool.
  /// @param _ethUsdFeed Chainlink ETH/USD feed.
  constructor(
    IERC20 _dai,
    address _usdc,
    address _usdt,
    address _weth,
    IUniversalRouter _router,
    ICurve3Pool _threePool,
    AggregatorV3Interface _ethUsdFeed
  ) {
    DAI = _dai;
    // Self-deploys the implementation so it is discoverable off-chain at this factory's nonce 1.
    IMPLEMENTATION = address(new SwapEscrow(_dai, _usdc, _usdt, _weth, _router, _threePool, _ethUsdFeed));
  }

  /// @notice Deploy the escrow for `_args` and run it, paying the caller its relayer tip.
  /// @dev Returns the address and does nothing else while the escrow holds no more DAI than the tip, so every
  ///      execution swaps something. Safe to call speculatively on an address the withdrawal has not reached yet.
  /// @param _args The escrow's immutable args, which fix its address.
  /// @return escrow The escrow address.
  function deployAndExecute(SwapEscrow.Args calldata _args) external returns (address escrow) {
    escrow = predictEscrowAddress(_args);

    uint256 balance = DAI.balanceOf(escrow);
    if (balance <= _args.relayerTip) {
      return escrow;
    }

    deploy(_args);
    SwapEscrow(escrow).execute(msg.sender);
    emit SwapEscrowExecuted(escrow, msg.sender);
  }

  /// @notice Deploy the escrow for `_args` without running it. A no-op if it already exists.
  /// @dev Separate from `deployAndExecute` so an escrow whose swap would revert can still be deployed, which is
  ///      what recovery needs.
  /// @param _args The escrow's immutable args, which fix its address.
  /// @return escrow The escrow address.
  function deploy(SwapEscrow.Args calldata _args) public returns (address escrow) {
    escrow = predictEscrowAddress(_args);
    if (escrow.code.length == 0) {
      Clones.cloneDeterministicWithImmutableArgs(IMPLEMENTATION, abi.encode(_args), bytes32(0));
    }
  }

  /// @notice The address the escrow for `_args` has, whether or not it is deployed. This is the address a
  ///         withdrawal is sent to.
  /// @param _args The escrow's immutable args.
  /// @return The escrow address.
  function predictEscrowAddress(SwapEscrow.Args calldata _args) public view returns (address) {
    return Clones.predictDeterministicAddressWithImmutableArgs(IMPLEMENTATION, abi.encode(_args), bytes32(0));
  }
}
