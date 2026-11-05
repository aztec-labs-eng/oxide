// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@oz/utils/math/Math.sol";
import {TransientSlot} from "@oz/utils/TransientSlot.sol";
import {IExecutor} from "@core/interfaces/IExecutor.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {PlainWithdrawalSubsidy} from "@periphery/PlainWithdrawalSubsidy.sol";
import {FeeChargingExecutorBase} from "@periphery/FeeChargingExecutorBase.sol";
import {RecoveryAuthLib} from "@periphery/RecoveryAuthLib.sol";
import {
  ThreePoolLib,
  USDC,
  USDT,
  THREE_POOL,
  POOL3_DAI_IDX,
  POOL3_USDT_IDX,
  MAINNET_CHAIN_ID
} from "@periphery/ThreePoolLib.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {IMakerPsm} from "@periphery/interfaces/IMakerPsm.sol";
import {Errors} from "@periphery/Errors.sol";

IMakerPsm constant LITE_PSM_USDC = IMakerPsm(0xf6e72Db5454dd049d0788e411b06CfAF16853042);

// solhint-disable-next-line oxide/no-comments
/**
 * @notice Pays out plain withdrawals.
 * @dev Based on the user payload length we select the payout:
 *
 * - Direct: (recipient, relayerTip)
 *   Pays the asset as is.
 * - Swap: (recipient, relayerTip, outputToken, minOut, recoveryCommitment)
 *   Swaps the asset to `outputToken` (USDC or USDT) for at least `minOut`. A swap can fail, so the payload also
 *   commits to a recovery account.
 */
contract PlainWithdrawalExecutor is FeeChargingExecutorBase {
  using SafeERC20 for IERC20;
  using TransientSlot for bytes32;
  using TransientSlot for TransientSlot.AddressSlot;

  event Recovered(bytes32 indexed withdrawalId, address indexed recipient, uint256 amount);

  uint256 internal constant DIRECT_USER_PAYLOAD_BYTES = 2 * 32;
  uint256 internal constant SWAP_USER_PAYLOAD_BYTES = 5 * 32;
  uint256 internal constant RELAYER_PAYLOAD_BYTES = 20;

  uint256 internal constant WAD = 1e18;

  bytes32 internal constant RECOVERY_RECIPIENT_SLOT = keccak256("oxide.PlainWithdrawalExecutor.recoveryRecipient");

  PlainWithdrawalSubsidy public immutable SUBSIDY;

  constructor(
    address _portal,
    uint256 _fee,
    address _feeBeneficiary,
    address _subsidyOwner,
    AggregatorV3Interface _priceFeed
  ) FeeChargingExecutorBase(_portal, _fee, _feeBeneficiary) {
    SUBSIDY = new PlainWithdrawalSubsidy(_subsidyOwner, ASSET, address(this), _priceFeed);
  }

  function recover(
    IOxidePortal.WithdrawArgs calldata _args,
    bytes32 _recoverySalt,
    address _account,
    bytes calldata _signature,
    address _recipient,
    uint256 _deadline
  ) external {
    require(_args.content.executor == address(this), Errors.PlainWithdrawalExecutor__NotThisExecutor());
    require(_recipient != address(0), Errors.PlainWithdrawalExecutor__ZeroRecoveryRecipient());
    require(
      _args.userPayload.length == SWAP_USER_PAYLOAD_BYTES, Errors.PlainWithdrawalExecutor__RecoverRequiresSwapPayload()
    );
    (,,,, bytes32 recoveryCommitment) = _decodeSwapUserPayload(_args.userPayload);
    bytes32 digest = keccak256(abi.encode(address(this), block.chainid, _args.withdrawalId, _recipient, _deadline));
    RecoveryAuthLib.authorize(recoveryCommitment, _recoverySalt, _account, digest, _signature, _deadline);

    TransientSlot.AddressSlot recipientSlot = RECOVERY_RECIPIENT_SLOT.asAddress();
    recipientSlot.tstore(_recipient);
    IOxidePortal(PORTAL).withdraw(_args);
    recipientSlot.tstore(address(0));

    emit Recovered(_args.withdrawalId, _recipient, _args.content.amount - _args.content.proverTip - FEE);
  }

  // solhint-disable-next-line oxide/no-comments
  // We don't need to worry about re-entrancy here as portal is trusted and has re-entrancy guards implemented.
  function _execute(IExecutor.Flow _flow, uint256 _amount, bytes calldata _userPayload, bytes calldata _relayerPayload)
    internal
    override
  {
    address recoveryRecipient = RECOVERY_RECIPIENT_SLOT.asAddress().tload();
    if (recoveryRecipient != address(0)) {
      ASSET.safeTransfer(recoveryRecipient, _amount);
      return;
    }

    require(_relayerPayload.length == RELAYER_PAYLOAD_BYTES, Errors.PlainWithdrawalExecutor__InvalidRelayerPayload());
    address tipRecipient = address(bytes20(_relayerPayload));

    uint256 tipPayout = _userPayload.length == SWAP_USER_PAYLOAD_BYTES
      ? _paySwap(_amount, _userPayload, tipRecipient)
      : _payDirect(_amount, _userPayload, tipRecipient);

    if (tipRecipient != address(0)) {
      if (tipPayout > 0) {
        ASSET.safeTransfer(tipRecipient, tipPayout);
      }
      SUBSIDY.paySubsidy(_flow, tipRecipient);
    }
  }

  function _payDirect(uint256 _amount, bytes calldata _userPayload, address _tipRecipient)
    private
    returns (uint256 tipPayout)
  {
    (address recipient, uint256 relayerTip) = _decodeDirectUserPayload(_userPayload);
    _checkRecipientAndTip(recipient, relayerTip, _amount, _tipRecipient);
    ASSET.safeTransfer(recipient, _amount - relayerTip);
    tipPayout = relayerTip;
  }

  function _paySwap(uint256 _amount, bytes calldata _userPayload, address _tipRecipient)
    private
    returns (uint256 tipPayout)
  {
    require(block.chainid == MAINNET_CHAIN_ID, Errors.PlainWithdrawalExecutor__SwapOffMainnet());
    (address recipient, uint256 relayerTip, address outputToken, uint256 minOut,) = _decodeSwapUserPayload(_userPayload);
    _checkRecipientAndTip(recipient, relayerTip, _amount, _tipRecipient);
    uint256 dust;
    if (outputToken == address(USDC)) {
      dust = _buyUsdc(recipient, _amount - relayerTip, minOut);
    } else if (outputToken == address(USDT)) {
      _swapToUsdt(recipient, _amount - relayerTip, minOut);
    } else {
      revert Errors.PlainWithdrawalExecutor__UnsupportedOutputToken(outputToken);
    }
    tipPayout = relayerTip + dust;
  }

  function _checkRecipientAndTip(address _recipient, uint256 _relayerTip, uint256 _amount, address _tipRecipient)
    private
    pure
  {
    require(_recipient != address(0), Errors.PlainWithdrawalExecutor__ZeroRecipient());
    require(_relayerTip <= _amount, Errors.PlainWithdrawalExecutor__RelayerTipExceedsAmount());
    // solhint-disable-next-line oxide/no-comments
    // Assert that non-zero tip is sent to non-zero address.
    require(!(_relayerTip > 0 && _tipRecipient == address(0)), Errors.PlainWithdrawalExecutor__ZeroTipRecipient());
  }

  function _buyUsdc(address _recipient, uint256 _amountIn, uint256 _minOut) private returns (uint256 dust) {
    uint256 to18ConversionFactor = LITE_PSM_USDC.to18ConversionFactor();
    uint256 tout = LITE_PSM_USDC.tout();
    uint256 gemAmt = (_amountIn * WAD) / (to18ConversionFactor * (WAD + tout));
    require(gemAmt >= _minOut, Errors.PlainWithdrawalExecutor__InsufficientOutput(gemAmt, _minOut));

    uint256 daiIn = gemAmt * to18ConversionFactor;
    daiIn += (daiIn * tout) / WAD;
    ASSET.forceApprove(address(LITE_PSM_USDC), daiIn);
    dust = _amountIn - LITE_PSM_USDC.buyGem(_recipient, gemAmt);
  }

  function _swapToUsdt(address _recipient, uint256 _amountIn, uint256 _minOut) private {
    uint256 slippageBound = (_amountIn * (ThreePoolLib.BPS_DENOMINATOR - ThreePoolLib.SWAP_MAX_SLIPPAGE_BPS))
      / ThreePoolLib.BPS_DENOMINATOR / ThreePoolLib.STABLE_TO_DAI_DECIMAL_SCALE;
    ASSET.forceApprove(address(THREE_POOL), _amountIn);
    uint256 balanceBefore = USDT.balanceOf(address(this));
    THREE_POOL.exchange(POOL3_DAI_IDX, POOL3_USDT_IDX, _amountIn, Math.max(_minOut, slippageBound));
    USDT.safeTransfer(_recipient, USDT.balanceOf(address(this)) - balanceBefore);
  }

  function _decodeDirectUserPayload(bytes calldata _userPayload)
    private
    pure
    returns (address recipient, uint256 relayerTip)
  {
    require(_userPayload.length == DIRECT_USER_PAYLOAD_BYTES, Errors.PlainWithdrawalExecutor__InvalidUserPayload());
    uint256 recipientWord;
    assembly {
      recipientWord := calldataload(_userPayload.offset)
      relayerTip := calldataload(add(_userPayload.offset, 32))
    }
    require(recipientWord == uint160(recipientWord), Errors.PlainWithdrawalExecutor__InvalidUserPayload());
    recipient = address(uint160(recipientWord));
  }

  function _decodeSwapUserPayload(bytes calldata _userPayload)
    private
    pure
    returns (address recipient, uint256 relayerTip, address outputToken, uint256 minOut, bytes32 recoveryCommitment)
  {
    require(_userPayload.length == SWAP_USER_PAYLOAD_BYTES, Errors.PlainWithdrawalExecutor__InvalidUserPayload());
    uint256 recipientWord;
    uint256 outputTokenWord;
    assembly {
      recipientWord := calldataload(_userPayload.offset)
      relayerTip := calldataload(add(_userPayload.offset, 32))
      outputTokenWord := calldataload(add(_userPayload.offset, 64))
      minOut := calldataload(add(_userPayload.offset, 96))
      recoveryCommitment := calldataload(add(_userPayload.offset, 128))
    }
    require(
      recipientWord == uint160(recipientWord) && outputTokenWord == uint160(outputTokenWord),
      Errors.PlainWithdrawalExecutor__InvalidUserPayload()
    );
    recipient = address(uint160(recipientWord));
    outputToken = address(uint160(outputTokenWord));
  }
}
