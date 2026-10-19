// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {TransientSlot} from "@openzeppelin/contracts/utils/TransientSlot.sol";
import {IUniversalRouter} from "@uniswap/universal-router/contracts/interfaces/IUniversalRouter.sol";
import {Commands} from "@uniswap/universal-router/contracts/libraries/Commands.sol";
import {UniswapV2Library} from "@uniswap/universal-router/contracts/modules/uniswap/v2/UniswapV2Library.sol";
import {IUniswapV2Pair} from "@uniswap/v2-core/contracts/interfaces/IUniswapV2Pair.sol";
import {IWETH9} from "@uniswap/v4-periphery/src/interfaces/external/IWETH9.sol";
import {ActionConstants} from "@uniswap/v4-periphery/src/libraries/ActionConstants.sol";
import {IExecutor} from "@core/interfaces/IExecutor.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {UniversalRouterLib} from "@periphery/fpc_funder/UniversalRouterLib.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {ICurve3Pool} from "@periphery/interfaces/ICurve3Pool.sol";
import {EthUsdMinOutLib} from "@periphery/EthUsdMinOutLib.sol";
import {RecoveryCommitmentLib} from "@periphery/RecoveryCommitmentLib.sol";
import {RecoverySignatureLib} from "@periphery/RecoverySignatureLib.sol";
import {ThreePoolLib, POOL3_USDC_IDX, POOL3_USDT_IDX} from "@periphery/ThreePoolLib.sol";

contract SwapExecutor is IExecutor {
  using SafeERC20 for IERC20;
  using TransientSlot for bytes32;
  using TransientSlot for TransientSlot.AddressSlot;

  struct UserPayload {
    uint8 route;
    address recipient;
    uint256 daiForGas;
    uint256 minEthForGas;
    bytes32 recoveryCommitment;
    uint256 relayerTip;
  }

  error SwapExecutor__InvalidPortal();
  error SwapExecutor__PortalUnderlyingMismatch();
  error SwapExecutor__FeedWithoutCode();
  error SwapExecutor__UnauthorizedCaller();
  error SwapExecutor__InvalidUserPayload();
  error SwapExecutor__InvalidRelayerPayload();
  error SwapExecutor__ZeroRecipient();
  error SwapExecutor__ZeroTipRecipient();
  error SwapExecutor__UnknownRoute(uint8 route);
  error SwapExecutor__EthNotFromWeth();
  error SwapExecutor__EthTransferFailed();
  error SwapExecutor__DaiForGasOnEthRoute();
  error SwapExecutor__DaiForGasExceedsMax(uint256 daiForGas);
  error SwapExecutor__TipAndDaiForGasExceedAmount(uint256 relayerTip, uint256 daiForGas, uint256 amount);
  error SwapExecutor__EthForGasBelowMin(uint256 ethOut, uint256 minEthForGas);
  error SwapExecutor__NotThisExecutor();
  error SwapExecutor__ZeroTarget();
  error SwapExecutor__RecoveryExpired(uint256 deadline);
  error SwapExecutor__RecoveryCommitmentMismatch();
  error SwapExecutor__InvalidSignature();

  event WithdrawnInDai(bytes32 indexed withdrawalId, address indexed target, uint256 amount);

  uint8 public constant ROUTE_USDC = 0;
  uint8 public constant ROUTE_USDT = 1;
  uint8 public constant ROUTE_ETH = 2;
  uint8 public constant ROUTE_DAI = 3;

  uint256 internal constant USER_PAYLOAD_BYTES = 101;
  uint256 internal constant RELAYER_PAYLOAD_BYTES = 20;

  uint24 internal constant USDC_WETH_POOL_FEE = 500;

  uint256 public constant BPS_DENOMINATOR = ThreePoolLib.BPS_DENOMINATOR;
  uint256 public constant STABLE_MAX_SLIPPAGE_BPS = 100;
  uint256 public constant ETH_MAX_SLIPPAGE_BPS = 200;
  uint256 public constant MAX_PRICE_AGE = EthUsdMinOutLib.MAX_PRICE_AGE;
  uint256 public constant MAX_DAI_FOR_GAS = 50e18;

  bytes32 internal constant RECOVERY_TARGET_SLOT = keccak256("oxide.SwapExecutor.recoveryTarget");

  address public immutable PORTAL;
  IERC20 public immutable DAI;
  address public immutable USDC;
  address public immutable USDT;
  address public immutable WETH;
  IUniversalRouter public immutable UNISWAP_UNIVERSAL_ROUTER;
  ICurve3Pool public immutable THREE_POOL;
  AggregatorV3Interface public immutable ETH_USD_FEED;
  IUniswapV2Pair public immutable DAI_WETH_PAIR;
  bool internal immutable DAI_IS_TOKEN0;

  constructor(
    IOxidePortal _portal,
    IERC20 _dai,
    address _usdc,
    address _usdt,
    address _weth,
    IUniversalRouter _router,
    ICurve3Pool _threePool,
    AggregatorV3Interface _ethUsdFeed,
    IUniswapV2Pair _daiWethPair
  ) {
    require(address(_portal).code.length > 0, SwapExecutor__InvalidPortal());
    require(address(_portal.UNDERLYING()) == address(_dai), SwapExecutor__PortalUnderlyingMismatch());
    require(address(_ethUsdFeed).code.length > 0, SwapExecutor__FeedWithoutCode());
    PORTAL = address(_portal);
    DAI = _dai;
    USDC = _usdc;
    USDT = _usdt;
    WETH = _weth;
    UNISWAP_UNIVERSAL_ROUTER = _router;
    THREE_POOL = _threePool;
    ETH_USD_FEED = _ethUsdFeed;
    DAI_WETH_PAIR = _daiWethPair;
    DAI_IS_TOKEN0 = address(_dai) < _weth;
  }

  receive() external payable {
    require(msg.sender == WETH, SwapExecutor__EthNotFromWeth());
  }

  function execute(IExecutor.Flow, uint256 _amount, bytes calldata _userPayload, bytes calldata _relayerPayload)
    external
  {
    require(msg.sender == PORTAL, SwapExecutor__UnauthorizedCaller());

    address recoveryTarget = RECOVERY_TARGET_SLOT.asAddress().tload();
    if (recoveryTarget != address(0)) {
      DAI.safeTransfer(recoveryTarget, _amount);
      return;
    }

    UserPayload memory payload = _decodeUserPayload(_userPayload);
    address tipRecipient = _decodeRelayerPayload(_relayerPayload);
    require(payload.recipient != address(0), SwapExecutor__ZeroRecipient());
    require(payload.relayerTip == 0 || tipRecipient != address(0), SwapExecutor__ZeroTipRecipient());
    require(payload.route != ROUTE_ETH || payload.daiForGas == 0, SwapExecutor__DaiForGasOnEthRoute());
    require(payload.daiForGas <= MAX_DAI_FOR_GAS, SwapExecutor__DaiForGasExceedsMax(payload.daiForGas));
    require(
      payload.relayerTip + payload.daiForGas <= _amount,
      SwapExecutor__TipAndDaiForGasExceedAmount(payload.relayerTip, payload.daiForGas, _amount)
    );

    uint256 amountIn = _amount - payload.relayerTip;
    uint256 ethOut = payload.daiForGas > 0 ? _swapDaiToEth(payload.daiForGas, payload.minEthForGas) : 0;
    if (ethOut > 0) {
      amountIn -= payload.daiForGas;
    }
    if (amountIn > 0) {
      _swap(payload.route, payload.recipient, amountIn);
    }
    if (payload.relayerTip > 0) {
      DAI.safeTransfer(tipRecipient, payload.relayerTip);
    }
    if (ethOut > 0) {
      _sendEth(payload.recipient, ethOut);
    }
  }

  function withdrawInDai(
    IOxidePortal.WithdrawArgs calldata _args,
    bytes32 _recoverySalt,
    address _account,
    bytes calldata _signature,
    address _target,
    uint256 _deadline
  ) external {
    require(_args.content.executor == address(this), SwapExecutor__NotThisExecutor());
    require(block.timestamp <= _deadline, SwapExecutor__RecoveryExpired(_deadline));
    require(_target != address(0), SwapExecutor__ZeroTarget());
    require(
      RecoveryCommitmentLib.deriveRecoveryCommitment(_recoverySalt, _account)
        == _decodeUserPayload(_args.userPayload).recoveryCommitment,
      SwapExecutor__RecoveryCommitmentMismatch()
    );
    bytes32 digest = keccak256(abi.encode(address(this), block.chainid, _args.withdrawalId, _target, _deadline));
    require(RecoverySignatureLib.isValidSignature(_account, digest, _signature), SwapExecutor__InvalidSignature());

    TransientSlot.AddressSlot slot = RECOVERY_TARGET_SLOT.asAddress();
    slot.tstore(_target);
    IOxidePortal(PORTAL).withdraw(_args);
    slot.tstore(address(0));

    emit WithdrawnInDai(_args.withdrawalId, _target, _args.content.amount - _args.content.proverTip);
  }

  function _swap(uint8 _route, address _recipient, uint256 _amountIn) private {
    if (_route == ROUTE_USDC) {
      IERC20(USDC).safeTransfer(_recipient, _exchangeDai(POOL3_USDC_IDX, USDC, _amountIn));
    } else if (_route == ROUTE_USDT) {
      IERC20(USDT).safeTransfer(_recipient, _exchangeDai(POOL3_USDT_IDX, USDT, _amountIn));
    } else if (_route == ROUTE_ETH) {
      uint256 ethMinOut = _ethMinOut(_amountIn);
      uint256 usdcAmount = _exchangeDai(POOL3_USDC_IDX, USDC, _amountIn);
      IERC20(USDC).safeTransfer(address(UNISWAP_UNIVERSAL_ROUTER), usdcAmount);

      bytes memory commands = abi.encodePacked(uint8(Commands.V3_SWAP_EXACT_IN), uint8(Commands.UNWRAP_WETH));
      bytes[] memory inputs = new bytes[](2);
      inputs[0] = UniversalRouterLib.v3SwapExactInInput(
        ActionConstants.ADDRESS_THIS, usdcAmount, ethMinOut, abi.encodePacked(USDC, USDC_WETH_POOL_FEE, WETH)
      );
      inputs[1] = UniversalRouterLib.unwrapWethInput(_recipient, ethMinOut);
      UNISWAP_UNIVERSAL_ROUTER.execute(commands, inputs, block.timestamp);
    } else if (_route == ROUTE_DAI) {
      DAI.safeTransfer(_recipient, _amountIn);
    } else {
      revert SwapExecutor__UnknownRoute(_route);
    }
  }

  function _swapDaiToEth(uint256 _amountIn, uint256 _minEthOut) private returns (uint256 ethOut) {
    (uint256 reserve0, uint256 reserve1,) = DAI_WETH_PAIR.getReserves();
    (uint256 daiReserve, uint256 wethReserve) = DAI_IS_TOKEN0 ? (reserve0, reserve1) : (reserve1, reserve0);
    ethOut = UniswapV2Library.getAmountOut(_amountIn, daiReserve, wethReserve);
    require(ethOut >= _minEthOut, SwapExecutor__EthForGasBelowMin(ethOut, _minEthOut));
    if (ethOut == 0) {
      return 0;
    }

    DAI.safeTransfer(address(DAI_WETH_PAIR), _amountIn);
    (uint256 amount0Out, uint256 amount1Out) = DAI_IS_TOKEN0 ? (uint256(0), ethOut) : (ethOut, uint256(0));
    DAI_WETH_PAIR.swap(amount0Out, amount1Out, address(this), "");
    IWETH9(WETH).withdraw(ethOut);
  }

  function _sendEth(address _recipient, uint256 _amount) private {
    (bool success,) = _recipient.call{value: _amount}("");
    require(success, SwapExecutor__EthTransferFailed());
  }

  function _exchangeDai(int128 _idxOut, address _tokenOut, uint256 _amountIn) private returns (uint256) {
    return ThreePoolLib.swapDaiTo(THREE_POOL, address(DAI), _idxOut, _tokenOut, _amountIn, STABLE_MAX_SLIPPAGE_BPS);
  }

  function _ethMinOut(uint256 _amountIn) private view returns (uint256) {
    return EthUsdMinOutLib.ethMinOut(ETH_USD_FEED, _amountIn, ETH_MAX_SLIPPAGE_BPS);
  }

  function _decodeUserPayload(bytes calldata _payload) private pure returns (UserPayload memory payload) {
    require(_payload.length == USER_PAYLOAD_BYTES, SwapExecutor__InvalidUserPayload());
    payload.route = uint8(_payload[0]);
    payload.recipient = address(bytes20(_payload[1:21]));
    payload.daiForGas = uint128(bytes16(_payload[21:37]));
    payload.minEthForGas = uint128(bytes16(_payload[37:53]));
    payload.recoveryCommitment = bytes32(_payload[53:85]);
    payload.relayerTip = uint128(bytes16(_payload[85:101]));
  }

  function _decodeRelayerPayload(bytes calldata _payload) private pure returns (address) {
    require(_payload.length == RELAYER_PAYLOAD_BYTES, SwapExecutor__InvalidRelayerPayload());
    return address(bytes20(_payload));
  }
}
