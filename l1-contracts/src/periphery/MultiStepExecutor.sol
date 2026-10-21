// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {Address} from "@oz/utils/Address.sol";
import {Math} from "@oz/utils/math/Math.sol";
import {TransientSlot} from "@oz/utils/TransientSlot.sol";
import {IExecutor} from "@core/interfaces/IExecutor.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {FeeChargingExecutorBase} from "@periphery/FeeChargingExecutorBase.sol";
import {RecoveryCommitmentLib} from "@periphery/RecoveryCommitmentLib.sol";
import {Errors} from "@periphery/Errors.sol";

contract MultiStepExecutor is FeeChargingExecutorBase {
  using SafeERC20 for IERC20;
  using TransientSlot for bytes32;
  using TransientSlot for TransientSlot.AddressSlot;

  struct Step {
    address target;
    bytes data;
  }

  struct Transfer {
    uint256 amount;
    address recipient;
  }

  struct UserPayload {
    uint256 relayerTip;
    bytes32 recoveryCommitment;
    Transfer[] transfers;
    Step[] steps;
  }

  event Recovered(bytes32 indexed withdrawalId, address indexed recipient, uint256 amount);

  uint256 internal constant RELAYER_PAYLOAD_BYTES = 20;

  bytes32 internal constant RECOVERY_RECIPIENT_SLOT = keccak256("oxide.MultiStepExecutor.recoveryRecipient");

  constructor(address _portal, uint256 _fee, address _feeBeneficiary)
    FeeChargingExecutorBase(_portal, _fee, _feeBeneficiary)
  {}

  function recover(
    IOxidePortal.WithdrawArgs calldata _args,
    bytes32 _recoverySalt,
    address _account,
    bytes calldata _signature,
    address _recipient,
    uint256 _deadline
  ) external {
    require(_args.content.executor == address(this), Errors.MultiStepExecutor__NotThisExecutor());
    require(block.timestamp <= _deadline, Errors.MultiStepExecutor__RecoveryExpired(_deadline));
    require(_recipient != address(0), Errors.MultiStepExecutor__ZeroRecoveryRecipient());
    bytes32 derivedCommitment = RecoveryCommitmentLib.deriveRecoveryCommitment(_recoverySalt, _account);
    bytes32 payloadCommitment = abi.decode(_args.userPayload, (UserPayload)).recoveryCommitment;
    require(derivedCommitment == payloadCommitment, Errors.MultiStepExecutor__RecoveryCommitmentMismatch());
    bytes32 digest = keccak256(abi.encode(address(this), block.chainid, _args.withdrawalId, _recipient, _deadline));
    require(_isValidSignature(_account, digest, _signature), Errors.MultiStepExecutor__InvalidSignature());

    TransientSlot.AddressSlot slot = RECOVERY_RECIPIENT_SLOT.asAddress();
    slot.tstore(_recipient);
    IOxidePortal(PORTAL).withdraw(_args);
    slot.tstore(address(0));

    uint256 executorAmount = _args.content.amount - _args.content.proverTip;
    uint256 fee = Math.min(FEE, executorAmount);
    emit Recovered(_args.withdrawalId, _recipient, executorAmount - fee);
  }

  function _execute(IExecutor.Flow, uint256 _amount, bytes calldata _userPayload, bytes calldata _relayerPayload)
    internal
    override
  {
    address recoveryRecipient = RECOVERY_RECIPIENT_SLOT.asAddress().tload();
    if (recoveryRecipient != address(0)) {
      ASSET.safeTransfer(recoveryRecipient, _amount);
      return;
    }

    require(_relayerPayload.length == RELAYER_PAYLOAD_BYTES, Errors.MultiStepExecutor__InvalidRelayerPayload());

    UserPayload memory payload = abi.decode(_userPayload, (UserPayload));
    address tipRecipient = address(bytes20(_relayerPayload));
    uint256 net = _amount - payload.relayerTip;

    if (payload.relayerTip > 0) {
      ASSET.safeTransfer(tipRecipient, payload.relayerTip);
    }
    _distribute(payload.transfers, net);

    for (uint256 i = 0; i < payload.steps.length; i++) {
      Address.functionCall(payload.steps[i].target, payload.steps[i].data);
    }
  }

  function _isValidSignature(address _account, bytes32 _digest, bytes calldata _signature) private view returns (bool) {
    if (_account.code.length == 0) {
      (address recovered, ECDSA.RecoverError err,) =
        ECDSA.tryRecoverCalldata(MessageHashUtils.toEthSignedMessageHash(_digest), _signature);
      return err == ECDSA.RecoverError.NoError && recovered == _account;
    }
    return IERC1271(_account).isValidSignature(_digest, _signature) == IERC1271.isValidSignature.selector;
  }

  function _distribute(Transfer[] memory _transfers, uint256 _total) private {
    require(_transfers.length > 0, Errors.MultiStepExecutor__NoTransfers());
    uint256 remaining = _total;
    uint256 lastIndex = _transfers.length - 1;
    for (uint256 i = 0; i < lastIndex; i++) {
      remaining = _transferFixed(_transfers[i], remaining);
    }

    Transfer memory last = _transfers[lastIndex];
    require(last.amount == type(uint256).max, Errors.MultiStepExecutor__LastTransferNotMax());
    require(last.recipient != address(0), Errors.MultiStepExecutor__ZeroTransferRecipient());
    if (remaining > 0) {
      ASSET.safeTransfer(last.recipient, remaining);
    }
  }

  function _transferFixed(Transfer memory _transfer, uint256 _remaining) private returns (uint256) {
    require(_transfer.recipient != address(0), Errors.MultiStepExecutor__ZeroTransferRecipient());
    uint256 remaining = _remaining - _transfer.amount;
    ASSET.safeTransfer(_transfer.recipient, _transfer.amount);
    return remaining;
  }
}
