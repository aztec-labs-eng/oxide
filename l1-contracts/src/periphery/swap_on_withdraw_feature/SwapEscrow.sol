// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {IUniversalRouter} from "@uniswap/universal-router/contracts/interfaces/IUniversalRouter.sol";
import {Commands} from "@uniswap/universal-router/contracts/libraries/Commands.sol";
import {ActionConstants} from "@uniswap/v4-periphery/src/libraries/ActionConstants.sol";
import {UniversalRouterLib} from "@periphery/fpc_funder/UniversalRouterLib.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {EthUsdMinOutLib} from "@periphery/EthUsdMinOutLib.sol";

/// @notice Escrow for the swap-on-withdraw feature: a user withdraws DAI from Oxide to this contract's
///         counterfactual address and gets USDC, USDT, or ETH on L1 instead. Each escrow is an ERC-1167 clone of a
///         single implementation with `Args` embedded in the clone's bytecode as immutable args (deployed by
///         `SwapEscrowFactory`), so the CREATE2 address commits to
///         `(route, recipient, recoveryAddress, relayerTip, nonce)` and funds at that address can only move per the
///         user's intent.
///
///         Routes are hardcoded Uniswap v3 exact-in paths through the UniversalRouter, mirroring
///         `FPCFunderDAI._swapToFeeAsset` (fund the router with a direct transfer, `payerIsUser = false`). Pool
///         choices per researched mainnet TVL (Aug 2026): DAI/USDC 0.01% ~ $1.45M, USDC/USDT 0.01% ~ $35.5M,
///         USDC/WETH 0.05% ~ $97M. There is no direct DAI -> WETH hop because the DAI/WETH 0.05% pool is dead
///         (~$0.9M TVL); the ETH route goes through USDC instead.
///
///         MinOuts. `SwapEscrowFactory.deploy` is permissionless and DAI is flash-mintable, so a swap without
///         a minimum output could be sandwiched for almost the whole input in one bundle (`TX_AMOUNT_CAP` bounds the
///         user's own price impact, not what a sandwich extracts). Each route derives its minimum output at execution:
///         the stable routes read 1 DAI as 1 USD and require parity less `STABLE_MAX_SLIPPAGE_BPS` with no oracle;
///         the ETH route prices the input with the Chainlink ETH/USD feed (`EthUsdMinOutLib`) and requires
///         that value less `ETH_MAX_SLIPPAGE_BPS`. A minOut miss reverts `deploy`: nothing moves and no tip is paid.
///         The relayer counts each such revert as a failed attempt and eventually drops the operation; `deploy` stays
///         callable by anyone, notably the user.
///
///         Recovery. Funds the route can never deliver (a persistent minOut miss, an ETH recipient that rejects ETH)
///         leave through `recoverERC20` / `recoverETH`, signed by the committed `recoveryAddress` as in `SIPABase`.
///         A reverting `deploy` unwinds the clone, so `SwapEscrowFactory.deployEscrow` deploys it without executing.
contract SwapEscrow {
  using SafeERC20 for IERC20;

  /// @notice The per-escrow values baked into each clone's bytecode.
  struct Args {
    uint8 route;
    address recipient;
    /// @dev Signs recovery of funds the route cannot deliver; see `recoverERC20`. The zero address has no key, so
    ///      it disables recovery; the client builder rejects it. Not enforced here: funds land at the predicted
    ///      address before `deploy` runs, so a revert would only trap them harder.
    address recoveryAddress;
    uint256 relayerTip;
    bytes32 nonce;
  }

  error SwapEscrow__NotClone();
  error SwapEscrow__NotFactory();
  error SwapEscrow__UnknownRoute(uint8 route);
  error SwapEscrow__FeedWithoutCode();
  error SwapEscrow__InvalidSignature();
  error SwapEscrow__NonceAlreadyUsed();
  error SwapEscrow__EmptyBalance();
  error SwapEscrow__EthTransferFailed();

  uint8 public constant ROUTE_USDC = 0;
  uint8 public constant ROUTE_USDT = 1;
  uint8 public constant ROUTE_ETH = 2;

  uint24 internal constant DAI_USDC_POOL_FEE = 100;
  uint24 internal constant USDC_USDT_POOL_FEE = 100;
  uint24 internal constant USDC_WETH_POOL_FEE = 500;

  uint256 public constant BPS_DENOMINATOR = 10_000;
  /// @notice Slippage the stable routes accept from parity. Normal execution at `TX_AMOUNT_CAP` is under 5 bps;
  ///         moving the DAI/USDC or USDC/USDT 0.01% pool 1% costs an attacker more than 1% of a cap-size swap.
  uint256 public constant STABLE_MAX_SLIPPAGE_BPS = 100;
  /// @notice Slippage the ETH route accepts from the feed price: the feed's 50 bps deviation threshold, 6 bps of pool
  ///         fees, and headroom for the spot drift between feed updates.
  uint256 public constant ETH_MAX_SLIPPAGE_BPS = 200;
  /// @notice Oldest ETH/USD answer the ETH route accepts.
  uint256 public constant MAX_PRICE_AGE = EthUsdMinOutLib.MAX_PRICE_AGE;
  /// @dev DAI has 18 decimals; USDC and USDT have 6.
  uint256 internal constant DAI_TO_STABLE_DECIMAL_SCALE = 1e12;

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
  AggregatorV3Interface public immutable ETH_USD_FEED;

  /// @notice Recovery nonces already consumed by `recoverERC20` / `recoverETH`.
  mapping(bytes32 nonce => bool used) public usedNonces;

  constructor(
    IERC20 _dai,
    address _usdc,
    address _usdt,
    address _weth,
    IUniversalRouter _router,
    AggregatorV3Interface _ethUsdFeed
  ) {
    require(address(_ethUsdFeed).code.length > 0, SwapEscrow__FeedWithoutCode());
    FACTORY = msg.sender;
    DAI = _dai;
    USDC = _usdc;
    USDT = _usdt;
    WETH = _weth;
    UNISWAP_UNIVERSAL_ROUTER = _router;
    ETH_USD_FEED = _ethUsdFeed;
  }

  function route() external view returns (uint8) {
    return _args().route;
  }

  function recipient() external view returns (address) {
    return _args().recipient;
  }

  function recoveryAddress() external view returns (address) {
    return _args().recoveryAddress;
  }

  function relayerTip() external view returns (uint256) {
    return _args().relayerTip;
  }

  function nonce() external view returns (bytes32) {
    return _args().nonce;
  }

  /// @notice Swap the DAI balance above `relayerTip` along the committed route to the committed recipient, then pay
  ///         `relayerTip` to `_tipRecipient`. Factory-only: the factory's balance gate is what makes calling this safe,
  ///         and the factory passes its own caller as `_tipRecipient`. Reverts when the swap output is below the
  ///         route's minOut, so no tip is paid for a swap that did not happen.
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

  /// @notice Escape hatch for ERC20 funds the committed route cannot deliver. The holder of the recovery key signs
  ///         `(target, token, nonce)` and the escrow's entire `token` balance is sent to `target`. `nonce` is stored
  ///         and prevents signature replay.
  function recoverERC20(bytes calldata _signature, address _target, address _token, bytes32 _nonce) external {
    uint256 balance = IERC20(_token).balanceOf(address(this));
    require(balance > 0, SwapEscrow__EmptyBalance());
    require(!usedNonces[_nonce], SwapEscrow__NonceAlreadyUsed());

    bytes32 digest = MessageHashUtils.toEthSignedMessageHash(
      keccak256(abi.encode(address(this), block.chainid, _target, _token, _nonce))
    );
    require(ECDSA.recover(digest, _signature) == _args().recoveryAddress, SwapEscrow__InvalidSignature());

    usedNonces[_nonce] = true;
    IERC20(_token).safeTransfer(_target, balance);
  }

  /// @notice Just like `recoverERC20` but for ETH.
  function recoverETH(bytes calldata _signature, address _target, bytes32 _nonce) external {
    uint256 balance = address(this).balance;
    require(balance > 0, SwapEscrow__EmptyBalance());
    require(!usedNonces[_nonce], SwapEscrow__NonceAlreadyUsed());

    bytes32 digest =
      MessageHashUtils.toEthSignedMessageHash(keccak256(abi.encode(address(this), block.chainid, _target, _nonce)));
    require(ECDSA.recover(digest, _signature) == _args().recoveryAddress, SwapEscrow__InvalidSignature());

    usedNonces[_nonce] = true;
    (bool success,) = _target.call{value: balance}("");
    require(success, SwapEscrow__EthTransferFailed());
  }

  function _swap(uint8 _route, address _recipient, uint256 _amountIn) private {
    DAI.safeTransfer(address(UNISWAP_UNIVERSAL_ROUTER), _amountIn);

    bytes memory commands;
    bytes[] memory inputs;
    if (_route == ROUTE_USDC) {
      commands = abi.encodePacked(uint8(Commands.V3_SWAP_EXACT_IN));
      inputs = new bytes[](1);
      inputs[0] = UniversalRouterLib.v3SwapExactInInput(
        _recipient, _amountIn, _stableMinOut(_amountIn), abi.encodePacked(address(DAI), DAI_USDC_POOL_FEE, USDC)
      );
    } else if (_route == ROUTE_USDT) {
      commands = abi.encodePacked(uint8(Commands.V3_SWAP_EXACT_IN));
      inputs = new bytes[](1);
      inputs[0] = UniversalRouterLib.v3SwapExactInInput(
        _recipient,
        _amountIn,
        _stableMinOut(_amountIn),
        abi.encodePacked(address(DAI), DAI_USDC_POOL_FEE, USDC, USDC_USDT_POOL_FEE, USDT)
      );
    } else if (_route == ROUTE_ETH) {
      uint256 ethMinOut = _ethMinOut(_amountIn);
      commands = abi.encodePacked(uint8(Commands.V3_SWAP_EXACT_IN), uint8(Commands.UNWRAP_WETH));
      inputs = new bytes[](2);
      // The minOut is set on both legs: the v3 leg rejects a short swap, the unwrap rejects a short router balance.
      inputs[0] = UniversalRouterLib.v3SwapExactInInput(
        ActionConstants.ADDRESS_THIS,
        _amountIn,
        ethMinOut,
        abi.encodePacked(address(DAI), DAI_USDC_POOL_FEE, USDC, USDC_WETH_POOL_FEE, WETH)
      );
      inputs[1] = UniversalRouterLib.unwrapWethInput(_recipient, ethMinOut);
    } else {
      revert SwapEscrow__UnknownRoute(_route);
    }

    UNISWAP_UNIVERSAL_ROUTER.execute(commands, inputs, block.timestamp);
  }

  /// @dev Minimum stable output (6 decimals) for `_amountIn` DAI (18 decimals) read as USD.
  function _stableMinOut(uint256 _amountIn) private pure returns (uint256) {
    return (_amountIn * (BPS_DENOMINATOR - STABLE_MAX_SLIPPAGE_BPS)) / BPS_DENOMINATOR / DAI_TO_STABLE_DECIMAL_SCALE;
  }

  /// @dev Minimum ETH output (wei) for `_amountIn` DAI read as USD, priced by the ETH/USD feed.
  function _ethMinOut(uint256 _amountIn) private view returns (uint256) {
    return EthUsdMinOutLib.ethMinOut(ETH_USD_FEED, _amountIn, ETH_MAX_SLIPPAGE_BPS);
  }

  /// @dev Decode the clone's immutable args from its own bytecode. The bare implementation has none (and never
  ///      holds funds), so it reverts.
  function _args() private view returns (Args memory) {
    require(address(this) != IMPLEMENTATION, SwapEscrow__NotClone());
    return abi.decode(Clones.fetchCloneArgs(address(this)), (Args));
  }
}
