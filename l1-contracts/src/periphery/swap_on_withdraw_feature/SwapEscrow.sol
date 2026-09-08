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
import {ICurve3Pool} from "@periphery/interfaces/ICurve3Pool.sol";
import {EthUsdMinOutLib} from "@periphery/EthUsdMinOutLib.sol";

/// @title SwapEscrow
/// @notice Lets a user withdraw DAI from Oxide and be paid in USDC, USDT or ETH instead. The user withdraws to an
///         address worked out in advance; a relayer then deploys the escrow there, and it swaps the DAI along the
///         route its address commits to and pays the recipient.
/// @dev Each escrow is an ERC-1167 clone of one implementation, with `Args` appended to the clone's bytecode as
///      immutable args. `SwapEscrowFactory` deploys it with CREATE2, salt zero, over `abi.encode(Args)`, so the
///      address commits to the whole struct in declaration order: `route`, `recipient`, `recoveryAddress`,
///      `relayerTip`, `nonce`. Encode them in any other order and every escrow address changes, and a withdrawal
///      sent to one is stuck. Slippage is bounded against a Chainlink feed.
///
///      TODO: take the minimum outputs from the withdrawal message itself once withdraw-and-execute lands, and drop
///      the feed.
contract SwapEscrow {
  using SafeERC20 for IERC20;

  /// @notice The per-escrow values baked into a clone's bytecode. This is the order the address commits to.
  struct Args {
    /// @notice Which payout route to take; one of the `ROUTE_*` constants.
    uint8 route;
    /// @notice Who the swapped funds go to.
    address recipient;
    /// @notice Signer that can pull funds out when the swap cannot run.
    address recoveryAddress;
    /// @notice DAI kept back from the swap and paid to whoever executes the escrow.
    uint256 relayerTip;
    /// @notice Distinguishes two otherwise identical escrows, so each withdrawal gets its own address.
    bytes32 nonce;
  }

  error SwapEscrow__NotClone();
  error SwapEscrow__NotFactory();
  error SwapEscrow__UnknownRoute(uint8 route);
  error SwapEscrow__FeedWithoutCode();
  error SwapEscrow__InvalidSignature();
  error SwapEscrow__NonceAlreadyUsed();
  error SwapEscrow__RecoveryExpired(uint256 deadline);
  error SwapEscrow__EmptyBalance();
  error SwapEscrow__EthTransferFailed();

  /// @notice Emitted when a recovery pulls funds out.
  /// @param token Token recovered; zero for ETH.
  /// @param target Where they went.
  /// @param amount How much.
  event SwapEscrowRecovered(address indexed token, address indexed target, uint256 amount);

  /// @notice Route paying the recipient in USDC.
  uint8 public constant ROUTE_USDC = 0;
  /// @notice Route paying the recipient in USDT.
  uint8 public constant ROUTE_USDT = 1;
  /// @notice Route paying the recipient in ETH.
  uint8 public constant ROUTE_ETH = 2;

  uint24 internal constant USDC_WETH_POOL_FEE = 500;

  // Coin indices of the Curve 3pool
  int128 internal constant POOL3_DAI_IDX = 0;
  int128 internal constant POOL3_USDC_IDX = 1;
  int128 internal constant POOL3_USDT_IDX = 2;

  uint256 public constant BPS_DENOMINATOR = 10_000;
  /// @notice Slippage the DAI -> stablecoin hop accepts against par.
  uint256 public constant STABLE_MAX_SLIPPAGE_BPS = 100;
  /// @notice Slippage the DAI -> ETH route accepts against the Chainlink ETH/USD price.
  uint256 public constant ETH_MAX_SLIPPAGE_BPS = 200;
  /// @notice Oldest feed answer the ETH route accepts.
  uint256 public constant MAX_PRICE_AGE = EthUsdMinOutLib.MAX_PRICE_AGE;
  /// @dev DAI has 18 decimals; USDC and USDT have 6.
  uint256 internal constant DAI_TO_STABLE_DECIMAL_SCALE = 1e12;

  /// @dev Clones run this code by delegatecall, so `address(this)` equals this only on the bare implementation.
  address private immutable IMPLEMENTATION = address(this);
  /// @notice The factory that deployed this implementation, and the only address allowed to call `execute`.
  address public immutable FACTORY;

  /// @notice The tokens and venues the routes trade through. Constructor parameters rather than constants so the
  ///         anvil end-to-end can pass mocks; the mainnet deploy passes the canonical addresses.
  // TODO: hardcode these and etch the contracts in test environments instead.
  IERC20 public immutable DAI;
  address public immutable USDC;
  address public immutable USDT;
  address public immutable WETH;
  IUniversalRouter public immutable UNISWAP_UNIVERSAL_ROUTER;
  ICurve3Pool public immutable THREE_POOL;
  AggregatorV3Interface public immutable ETH_USD_FEED;

  /// @notice Recovery nonces already spent, so a recovery signature works once.
  mapping(bytes32 nonce => bool used) public usedNonces;

  /// @param _dai Token every escrow is funded in.
  /// @param _usdc USDC token.
  /// @param _usdt USDT token.
  /// @param _weth WETH token, unwrapped on the ETH route.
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
    require(address(_ethUsdFeed).code.length > 0, SwapEscrow__FeedWithoutCode());
    FACTORY = msg.sender;
    DAI = _dai;
    USDC = _usdc;
    USDT = _usdt;
    WETH = _weth;
    UNISWAP_UNIVERSAL_ROUTER = _router;
    THREE_POOL = _threePool;
    ETH_USD_FEED = _ethUsdFeed;
  }

  /// @notice Which payout route this escrow takes.
  function route() external view returns (uint8) {
    return _args().route;
  }

  /// @notice Who the swapped funds go to.
  function recipient() external view returns (address) {
    return _args().recipient;
  }

  /// @notice Signer that can pull funds out through `recoverERC20` and `recoverETH`.
  function recoveryAddress() external view returns (address) {
    return _args().recoveryAddress;
  }

  /// @notice DAI kept back from the swap for whoever executes the escrow.
  function relayerTip() external view returns (uint256) {
    return _args().relayerTip;
  }

  /// @notice The value that separates this escrow's address from an otherwise identical one.
  function nonce() external view returns (bytes32) {
    return _args().nonce;
  }

  /// @notice Swap this escrow's DAI along its route, pay the recipient, and pay the tip to `_tipRecipient`.
  /// @dev Factory-only, and the factory only calls it once the balance is above the tip, which is what keeps the
  ///      subtraction below from underflowing.
  /// @param _tipRecipient Account paid the escrow's `relayerTip`.
  function execute(address _tipRecipient) external {
    require(msg.sender == FACTORY, SwapEscrow__NotFactory());
    Args memory args = _args();

    uint256 amountIn = DAI.balanceOf(address(this)) - args.relayerTip;
    if (amountIn > 0) {
      _swap(args.route, args.recipient, amountIn);
    }
    DAI.safeTransfer(_tipRecipient, args.relayerTip);
  }

  /// @notice Send this escrow's whole `_token` balance to `_target` on the recovery signer's authority. The escape
  ///         hatch for a swap that cannot run.
  /// @dev Permissionless to call: the signature is the authority. The recovery signer signs
  ///      `(address(this), block.chainid, _target, _token, _nonce, _deadline)` as an EIP-191 message, and `_nonce`
  ///      is spent, so the signature works once.
  /// @param _signature The recovery signer's signature.
  /// @param _target Recipient of the balance.
  /// @param _token Token to send.
  /// @param _nonce Single-use nonce, spent by this call.
  /// @param _deadline Last timestamp the signature may be used.
  function recoverERC20(bytes calldata _signature, address _target, address _token, bytes32 _nonce, uint256 _deadline)
    external
  {
    uint256 balance = IERC20(_token).balanceOf(address(this));
    require(balance > 0, SwapEscrow__EmptyBalance());
    require(!usedNonces[_nonce], SwapEscrow__NonceAlreadyUsed());
    require(block.timestamp <= _deadline, SwapEscrow__RecoveryExpired(_deadline));

    bytes32 digest = MessageHashUtils.toEthSignedMessageHash(
      keccak256(abi.encode(address(this), block.chainid, _target, _token, _nonce, _deadline))
    );
    require(ECDSA.recover(digest, _signature) == _args().recoveryAddress, SwapEscrow__InvalidSignature());

    usedNonces[_nonce] = true;
    IERC20(_token).safeTransfer(_target, balance);
    emit SwapEscrowRecovered(_token, _target, balance);
  }

  /// @notice Send this escrow's whole ETH balance to `_target` on the recovery signer's authority. Only DAI is ever
  ///         expected here; this is for ETH sent by mistake.
  /// @dev As `recoverERC20`, over `(address(this), block.chainid, _target, _nonce, _deadline)`. The two share one
  ///      nonce set.
  /// @param _signature The recovery signer's signature.
  /// @param _target Recipient of the balance.
  /// @param _nonce Single-use nonce, spent by this call.
  /// @param _deadline Last timestamp the signature may be used.
  function recoverETH(bytes calldata _signature, address _target, bytes32 _nonce, uint256 _deadline) external {
    uint256 balance = address(this).balance;
    require(balance > 0, SwapEscrow__EmptyBalance());
    require(!usedNonces[_nonce], SwapEscrow__NonceAlreadyUsed());
    require(block.timestamp <= _deadline, SwapEscrow__RecoveryExpired(_deadline));

    bytes32 digest = MessageHashUtils.toEthSignedMessageHash(
      keccak256(abi.encode(address(this), block.chainid, _target, _nonce, _deadline))
    );
    require(ECDSA.recover(digest, _signature) == _args().recoveryAddress, SwapEscrow__InvalidSignature());

    usedNonces[_nonce] = true;
    (bool success,) = _target.call{value: balance}("");
    require(success, SwapEscrow__EthTransferFailed());
    emit SwapEscrowRecovered(address(0), _target, balance);
  }

  /// @dev Swap `_amountIn` DAI down `_route` and pay `_recipient`. The stable routes are a single Curve hop; the
  ///      ETH route adds a Uniswap v3 hop into WETH and unwraps it.
  function _swap(uint8 _route, address _recipient, uint256 _amountIn) private {
    if (_route == ROUTE_USDC) {
      IERC20(USDC).safeTransfer(_recipient, _exchangeDai(POOL3_USDC_IDX, USDC, _amountIn));
    } else if (_route == ROUTE_USDT) {
      IERC20(USDT).safeTransfer(_recipient, _exchangeDai(POOL3_USDT_IDX, USDT, _amountIn));
    } else if (_route == ROUTE_ETH) {
      uint256 ethMinOut = _ethMinOut(_amountIn);
      uint256 usdcAmount = _exchangeDai(POOL3_USDC_IDX, USDC, _amountIn);
      // The v3 leg spends from the router's balance (`payerIsUser = false`), so a plain transfer funds it.
      IERC20(USDC).safeTransfer(address(UNISWAP_UNIVERSAL_ROUTER), usdcAmount);

      bytes memory commands = abi.encodePacked(uint8(Commands.V3_SWAP_EXACT_IN), uint8(Commands.UNWRAP_WETH));
      bytes[] memory inputs = new bytes[](2);
      // `ethMinOut` is measured against the DAI input, so it covers the 3pool hop as well: a short 3pool fill shows
      // up as a short WETH output. Both legs carry it: the v3 leg rejects a short swap, the unwrap rejects a short
      // router balance.
      inputs[0] = UniversalRouterLib.v3SwapExactInInput(
        ActionConstants.ADDRESS_THIS, usdcAmount, ethMinOut, abi.encodePacked(USDC, USDC_WETH_POOL_FEE, WETH)
      );
      inputs[1] = UniversalRouterLib.unwrapWethInput(_recipient, ethMinOut);
      UNISWAP_UNIVERSAL_ROUTER.execute(commands, inputs, block.timestamp);
    } else {
      revert SwapEscrow__UnknownRoute(_route);
    }
  }

  /// @dev Swap `_amountIn` DAI into coin `_idxOut` of the 3pool and return the whole `_tokenOut` balance. The pool
  ///      returns nothing, so the output is read as a balance.
  function _exchangeDai(int128 _idxOut, address _tokenOut, uint256 _amountIn) private returns (uint256) {
    DAI.forceApprove(address(THREE_POOL), _amountIn);
    THREE_POOL.exchange(POOL3_DAI_IDX, _idxOut, _amountIn, _stableMinOut(_amountIn));
    return IERC20(_tokenOut).balanceOf(address(this));
  }

  /// @dev Least stablecoin accepted for `_amountIn` DAI: par, less the slippage bound, scaled to 6 decimals.
  function _stableMinOut(uint256 _amountIn) private pure returns (uint256) {
    return (_amountIn * (BPS_DENOMINATOR - STABLE_MAX_SLIPPAGE_BPS)) / BPS_DENOMINATOR / DAI_TO_STABLE_DECIMAL_SCALE;
  }

  /// @dev Least ETH accepted for `_amountIn` DAI, priced by the feed. Reverts on a stale or invalid answer.
  function _ethMinOut(uint256 _amountIn) private view returns (uint256) {
    return EthUsdMinOutLib.ethMinOut(ETH_USD_FEED, _amountIn, ETH_MAX_SLIPPAGE_BPS);
  }

  /// @dev Decode the clone's immutable args out of its own bytecode. Reverts on the bare implementation, which has
  ///      none and holds no funds.
  function _args() private view returns (Args memory) {
    require(address(this) != IMPLEMENTATION, SwapEscrow__NotClone());
    return abi.decode(Clones.fetchCloneArgs(address(this)), (Args));
  }
}
