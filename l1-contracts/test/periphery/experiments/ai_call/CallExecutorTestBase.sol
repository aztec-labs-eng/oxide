// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {OxidePortal} from "@core/OxidePortal.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {CallExecutor} from "@periphery/experiments/ai_call/CallExecutor.sol";
import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";

abstract contract CallExecutorHelpers is OxidePortalBase {
  address internal constant RELAYER = address(0xCAFE);
  address internal constant L1_RECIPIENT = address(0xBEEF);
  address internal constant POST_FREEZE_RECIPIENT = address(0xF00D);
  bytes32 internal constant FALLBACK_COMMITMENT = bytes32(uint256(0xFA11BAC));
  uint256 internal constant RELAYER_TIP = 2e18;
  uint256 internal constant FALLBACK_RELAYER_TIP = 1e18;
  uint256 internal constant MIN_GAS = 500_000;

  uint256 internal withdrawalCount;

  function _payload(
    address _target,
    bytes memory _callData,
    uint256 _maxSpend,
    CallExecutor.OutputCheck[] memory _checks
  ) internal view returns (CallExecutor.UserPayload memory) {
    return CallExecutor.UserPayload({
      target: _target,
      callData: _callData,
      maxSpend: _maxSpend,
      permit2: address(0),
      relayerTip: RELAYER_TIP,
      fallbackRelayerTip: FALLBACK_RELAYER_TIP,
      fallbackRecipientCommitment: FALLBACK_COMMITMENT,
      postFreezeFallbackRecipient: POST_FREEZE_RECIPIENT,
      deadline: block.timestamp + 1 days,
      minGas: MIN_GAS,
      outputChecks: _checks
    });
  }

  function _oneCheck(address _token, address _account, uint256 _minDelta)
    internal
    pure
    returns (CallExecutor.OutputCheck[] memory checks)
  {
    checks = new CallExecutor.OutputCheck[](1);
    checks[0] = CallExecutor.OutputCheck({token: _token, account: _account, minDelta: _minDelta, query: ""});
  }

  function _relayerArgs() internal pure returns (bytes memory) {
    return abi.encodePacked(RELAYER);
  }

  function _callWithdrawArgs(OxidePortal _portal, address _executor, uint256 _amount, bytes memory _userPayload)
    internal
    returns (IOxidePortal.WithdrawArgs memory args)
  {
    bytes32 withdrawalId = keccak256(abi.encode("ai-call-withdrawal", withdrawalCount++));
    IOxidePortal.WithdrawContent memory content = IOxidePortal.WithdrawContent({
      executor: _executor,
      userPayloadHash: Hash.sha256ToField(_userPayload),
      amount: _amount,
      proverTip: 0,
      randomness: uint256(withdrawalId)
    });
    DataStructures.L2ToL1Msg memory message = DataStructures.L2ToL1Msg({
      sender: DataStructures.L2Actor({actor: _portal.L2_TOKEN(), version: ROLLUP_VERSION}),
      recipient: DataStructures.L1Actor({actor: address(_portal), chainId: block.chainid}),
      content: Hash.sha256ToField(
        abi.encodeWithSignature(
          "withdraw(address,bytes32,uint256,uint256,uint256)",
          content.executor,
          content.userPayloadHash,
          content.amount,
          content.proverTip,
          content.randomness
        )
      )
    });
    bytes32 digest = _teeWithdrawalFinalDigest(DEFAULT_ARCHIVE_ROOT, withdrawalId, Hash.sha256ToField(message));
    args = IOxidePortal.WithdrawArgs({
      content: content,
      userPayload: _userPayload,
      relayerPayload: _relayerArgs(),
      epochNumber: 2,
      numCheckpointsInEpoch: 1,
      leafIndex: 0,
      path: _dummyPath(),
      checkpointNumber: DEFAULT_CHECKPOINT_NUMBER,
      withdrawalId: withdrawalId,
      teeSignature: _signTee(TEST_TEE_PK, digest)
    });
  }
}
