// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IUniversalRouter} from "@uniswap/universal-router/contracts/interfaces/IUniversalRouter.sol";
import {Commands} from "@uniswap/universal-router/contracts/libraries/Commands.sol";
import {ActionConstants} from "@uniswap/v4-periphery/src/libraries/ActionConstants.sol";
import {UniversalRouterLib} from "@periphery/fpc_funder/UniversalRouterLib.sol";
import {ICurve3Pool} from "@periphery/interfaces/ICurve3Pool.sol";

/// @notice Escrow for swap-on-withdraw: a user withdraws DAI to this contract's counterfactual address and gets
///         USDC, USDT, or ETH on L1. Each escrow is an ERC-1167 clone with `Args` as immutable args, deployed by
///         `SwapEscrowFactory`, so the CREATE2 address commits to `(route, recipient, relayerTip, nonce)`.
///
///         Routes: DAI -> USDC and DAI -> USDT are single Curve 3pool hops; ETH is 3pool DAI -> USDC, then Uniswap
///         v3 USDC/WETH 0.05% through the UniversalRouter, unwrapped. No leg has a minimum output: at these pools'
///         depth a sandwich of a cap-size (`TX_AMOUNT_CAP`, 2583 DAI) swap breaks even only above $10.4k of input
///         (Sep 2026). `test/periphery/SwapRouteDepth.t.sol` guarantees that we are notified of this when the deposit
///         caps change.
///
///         The ETH route sends ETH to `recipient` with a plain call; a recipient that rejects ETH makes `execute`
///         revert and leaves the funds at the escrow.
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

  uint24 internal constant USDC_WETH_POOL_FEE = 500;

  // Coin indices of the Curve 3pool, as `Pool.sol` pins them.
  int128 internal constant POOL3_DAI_IDX = 0;
  int128 internal constant POOL3_USDC_IDX = 1;
  int128 internal constant POOL3_USDT_IDX = 2;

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
  ICurve3Pool public immutable THREE_POOL;

  constructor(
    IERC20 _dai,
    address _usdc,
    address _usdt,
    address _weth,
    IUniversalRouter _router,
    ICurve3Pool _threePool
  ) {
    FACTORY = msg.sender;
    DAI = _dai;
    USDC = _usdc;
    USDT = _usdt;
    WETH = _weth;
    UNISWAP_UNIVERSAL_ROUTER = _router;
    THREE_POOL = _threePool;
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
  /// @dev The factory only calls with a balance above the tip; the `amountIn > 0` guard is defense in depth.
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
    if (_route == ROUTE_USDC) {
      IERC20(USDC).safeTransfer(_recipient, _exchangeDai(POOL3_USDC_IDX, USDC, _amountIn));
    } else if (_route == ROUTE_USDT) {
      IERC20(USDT).safeTransfer(_recipient, _exchangeDai(POOL3_USDT_IDX, USDT, _amountIn));
    } else if (_route == ROUTE_ETH) {
      uint256 usdcAmount = _exchangeDai(POOL3_USDC_IDX, USDC, _amountIn);
      // The v3 leg spends from the router's balance (`payerIsUser = false`), so a plain transfer funds it.
      IERC20(USDC).safeTransfer(address(UNISWAP_UNIVERSAL_ROUTER), usdcAmount);
      bytes memory commands = abi.encodePacked(uint8(Commands.V3_SWAP_EXACT_IN), uint8(Commands.UNWRAP_WETH));
      bytes[] memory inputs = new bytes[](2);
      // Zero minimums on purpose; see the contract notice.
      inputs[0] = UniversalRouterLib.v3SwapExactInInput(
        ActionConstants.ADDRESS_THIS,
        usdcAmount,
        /* amountOutMinimum */
        0,
        abi.encodePacked(USDC, USDC_WETH_POOL_FEE, WETH)
      );
      inputs[1] = UniversalRouterLib.unwrapWethInput(
        _recipient,
        /* amountMinimum */
        0
      );
      UNISWAP_UNIVERSAL_ROUTER.execute(commands, inputs, block.timestamp);
    } else {
      revert SwapEscrow__UnknownRoute(_route);
    }
  }

  /// @dev Swap `_amountIn` DAI into 3pool coin `_idxOut`; returns the whole `_tokenOut` balance (the 3pool returns
  ///      nothing, and stray `_tokenOut` here belongs to the recipient too).
  function _exchangeDai(int128 _idxOut, address _tokenOut, uint256 _amountIn) private returns (uint256) {
    DAI.forceApprove(address(THREE_POOL), _amountIn);
    THREE_POOL.exchange(POOL3_DAI_IDX, _idxOut, _amountIn, 0);
    return IERC20(_tokenOut).balanceOf(address(this));
  }

  /// @dev Decode the clone's immutable args from its own bytecode. The bare implementation has none (and never
  ///      holds funds), so it reverts.
  function _args() private view returns (Args memory) {
    require(address(this) != IMPLEMENTATION, SwapEscrow__NotClone());
    return abi.decode(Clones.fetchCloneArgs(address(this)), (Args));
  }
}
