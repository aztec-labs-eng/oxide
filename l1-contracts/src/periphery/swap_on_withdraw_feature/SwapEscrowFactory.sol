// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IUniversalRouter} from "@uniswap/universal-router/contracts/interfaces/IUniversalRouter.sol";
import {ICurve3Pool} from "@periphery/interfaces/ICurve3Pool.sol";
import {SwapEscrow} from "./SwapEscrow.sol";

/// @dev See {SwapEscrow} for docs.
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
    ICurve3Pool _threePool
  ) {
    DAI = _dai;
    IMPLEMENTATION = address(new SwapEscrow(_dai, _usdc, _usdt, _weth, _router, _threePool));
  }

  /// @notice Deploy (if needed) and execute the escrow committed to `_args`, paying its tip to the caller. A no-op
  ///         until the escrow's DAI balance is greater than the tip, so every execution performs a nonzero swap.
  function deploy(SwapEscrow.Args calldata _args) external returns (address escrow) {
    escrow = predictEscrowAddress(_args);

    uint256 balance = DAI.balanceOf(escrow);
    if (balance <= _args.relayerTip) {
      return escrow;
    }

    // An observer can trigger deployment but cannot choose the deployed code: CREATE2 commits this factory, the
    // fixed salt, and clone init code containing IMPLEMENTATION plus _args. Existing code at this predicted address
    // is therefore the canonical escrow for these exact route/recipient/tip/nonce values and is safe to reuse.
    if (escrow.code.length == 0) {
      Clones.cloneDeterministicWithImmutableArgs(IMPLEMENTATION, abi.encode(_args), bytes32(0));
    }
    SwapEscrow(escrow).execute(msg.sender);
    emit SwapEscrowExecuted(escrow, msg.sender);
  }

  /// @notice The deterministic escrow address for `_args`, whether or not it is deployed.
  function predictEscrowAddress(SwapEscrow.Args calldata _args) public view returns (address) {
    return Clones.predictDeterministicAddressWithImmutableArgs(IMPLEMENTATION, abi.encode(_args), bytes32(0));
  }
}
