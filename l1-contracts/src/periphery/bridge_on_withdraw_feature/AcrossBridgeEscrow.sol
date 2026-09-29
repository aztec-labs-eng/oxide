// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ICurve3Pool} from "@periphery/interfaces/ICurve3Pool.sol";
import {IAcrossSpokePool} from "@periphery/interfaces/IAcrossSpokePool.sol";
import {EscrowBase} from "@periphery/EscrowBase.sol";
import {ThreePoolLib, POOL3_USDC_IDX, POOL3_USDT_IDX} from "@periphery/ThreePoolLib.sol";

contract AcrossBridgeEscrow is EscrowBase {
  using SafeERC20 for IERC20;

  // solhint-disable oxide/no-comments
  struct Args {
    // USDC or USDT. The escrow swaps DAI to it and deposits it on Across.
    address sourceToken;
    // EVM chain id.
    uint256 destinationChainId;
    address recipient;
    // Token that the recipient receives on the destination chain.
    address destinationToken;
    // Decimals of `destinationToken`, for example 18 for USDT on BNB.
    uint8 destinationTokenDecimals;
    // Fee in `sourceToken` units that the Across relayer keeps, including the destination gas.
    uint256 maxFee;
    bytes32 recoveryCommitment;
    // DAI paid to the relayer that executes the escrow.
    uint256 relayerTip;
    bytes32 nonce;
  }
  // solhint-enable oxide/no-comments

  error AcrossBridgeEscrow__UnsupportedSourceToken(address sourceToken);
  error AcrossBridgeEscrow__ZeroRecipient();
  error AcrossBridgeEscrow__DestinationDecimalsBelowSource(uint8 destinationTokenDecimals);
  error AcrossBridgeEscrow__AmountNotAboveMaxFee(uint256 amount, uint256 maxFee);

  uint8 public constant SOURCE_TOKEN_DECIMALS = 6;
  uint32 public constant FILL_DEADLINE_OFFSET = 6 hours;

  IERC20 public immutable DAI;
  address public immutable USDC;
  address public immutable USDT;
  ICurve3Pool public immutable THREE_POOL;
  IAcrossSpokePool public immutable SPOKE_POOL;

  constructor(IERC20 _dai, address _usdc, address _usdt, ICurve3Pool _threePool, IAcrossSpokePool _spokePool) {
    DAI = _dai;
    USDC = _usdc;
    USDT = _usdt;
    THREE_POOL = _threePool;
    SPOKE_POOL = _spokePool;
  }

  function sourceToken() external view returns (address) {
    return _args().sourceToken;
  }

  function destinationChainId() external view returns (uint256) {
    return _args().destinationChainId;
  }

  function recipient() external view returns (address) {
    return _args().recipient;
  }

  function destinationToken() external view returns (address) {
    return _args().destinationToken;
  }

  function destinationTokenDecimals() external view returns (uint8) {
    return _args().destinationTokenDecimals;
  }

  function maxFee() external view returns (uint256) {
    return _args().maxFee;
  }

  function relayerTip() external view returns (uint256) {
    return _args().relayerTip;
  }

  function nonce() external view returns (bytes32) {
    return _args().nonce;
  }

  function execute(address _tipRecipient) external override onlyFactory {
    Args memory args = _args();
    int128 poolIndex = _poolIndex(args.sourceToken);
    require(args.recipient != address(0), AcrossBridgeEscrow__ZeroRecipient());
    require(
      args.destinationTokenDecimals >= SOURCE_TOKEN_DECIMALS,
      AcrossBridgeEscrow__DestinationDecimalsBelowSource(args.destinationTokenDecimals)
    );

    uint256 daiAmount = DAI.balanceOf(address(this)) - args.relayerTip;
    // solhint-disable oxide/no-comments
    // An unfilled Across deposit refunds to the escrow. There is a small griefing vector: an attacker could send
    // tip + 1 wei of DAI, execute again to send the refund back to Across, and get their tip back. So we only send
    // to Across the funds that this swap produced, nothing else.
    // solhint-enable oxide/no-comments
    uint256 sourceBalanceBefore = IERC20(args.sourceToken).balanceOf(address(this));
    uint256 sourceBalanceAfter = ThreePoolLib.swapDaiTo(
      THREE_POOL, address(DAI), poolIndex, args.sourceToken, daiAmount, ThreePoolLib.SWAP_MAX_SLIPPAGE_BPS
    );
    uint256 sourceAmount = sourceBalanceAfter - sourceBalanceBefore;
    require(sourceAmount > args.maxFee, AcrossBridgeEscrow__AmountNotAboveMaxFee(sourceAmount, args.maxFee));
    uint256 destinationAmount =
      (sourceAmount - args.maxFee) * 10 ** (args.destinationTokenDecimals - SOURCE_TOKEN_DECIMALS);

    IERC20(args.sourceToken).forceApprove(address(SPOKE_POOL), sourceAmount);
    SPOKE_POOL.depositV3Now(
      address(this),
      args.recipient,
      args.sourceToken,
      args.destinationToken,
      sourceAmount,
      destinationAmount,
      args.destinationChainId,
      address(0),
      FILL_DEADLINE_OFFSET,
      0,
      ""
    );
    DAI.safeTransfer(_tipRecipient, args.relayerTip);
  }

  function _recoveryCommitment() internal view override returns (bytes32) {
    return _args().recoveryCommitment;
  }

  function _poolIndex(address _sourceToken) private view returns (int128) {
    if (_sourceToken == USDC) {
      return POOL3_USDC_IDX;
    }
    require(_sourceToken == USDT, AcrossBridgeEscrow__UnsupportedSourceToken(_sourceToken));
    return POOL3_USDT_IDX;
  }

  function _args() private view returns (Args memory) {
    return abi.decode(_cloneArgs(), (Args));
  }
}
