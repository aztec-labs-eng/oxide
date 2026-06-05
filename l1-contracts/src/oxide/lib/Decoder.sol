// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {ITEEPortal} from "../interfaces/ITEEPortal.sol";

/**
 * @title Decoder
 * @notice Parser for the opaque `_processData` blob the Pool hands to `TEEPortal.processWithdrawal`.
 *         Each operation's blob is `<4-byte selector> || abi.encode(<op args>)` — the same layout
 *         a direct call to that operation would produce. The parse functions return a calldata
 *         view into the caller's `_processData`, so args reach `_runWithdraw` / `_runRefundWithdrawal`
 *         without any intermediate memory allocation or copy.
 * @dev Each `<Op>Args` struct intentionally mirrors the field list (and order) of the public
 *      `ITEEPortal.<op>` entrypoint. That equivalence is what makes `assembly { args := payload.offset }`
 *      safe: standard-ABI `abi.encode(arg1, arg2, ...)` and a calldata struct with those fields in
 *      that order share the same head/tail layout.
 */
library Decoder {
  /// @notice Raised when `_processData` is too short to even contain an operation selector.
  error ProcessDataTooShort();

  /// @notice Calldata view of the `withdraw` operation arguments.
  struct WithdrawArgs {
    ITEEPortal.WithdrawContent content;
    uint256 epochNumber;
    uint256 leafIndex;
    bytes32[] path;
    uint256 checkpointNumber;
    bytes32 withdrawalId;
    bytes teeSignature;
  }

  /// @notice Calldata view of the `refundWithdrawal` operation arguments.
  struct RefundWithdrawalArgs {
    ITEEPortal.WithdrawContent content;
    uint256 epochNumber;
    uint256 leafIndex;
    bytes32[] frozenPath;
    bytes32[] currentPath;
    bytes32 withdrawalId;
    bytes teeSignature;
  }

  /// @notice Calldata view of the `refundFrozenNotes` operation arguments.
  // TODO(processor-tip): add `uint256 processorTip;` when the field is added to the public function
  // signature and the noir-circuit public inputs. Keep field order in sync with `ITEEPortal.refundFrozenNotes`.
  struct RefundFrozenNotesArgs {
    address recipient;
    uint256 amount;
    bytes32[] nullifiers;
    bytes proof;
    bytes teeSignature;
  }

  /// @notice Calldata view of the `refundFrozenDeposit` operation arguments.
  // TODO(processor-tip): add `uint256 processorTip;` when the field is added to the public function
  // signature and the noir-circuit public inputs. Keep field order in sync with `ITEEPortal.refundFrozenDeposit`.
  struct RefundFrozenDepositArgs {
    address recipient;
    uint256 amount;
    bytes32 siloedNullifier;
    bytes proof;
    bytes teeSignature;
  }

  /// @notice Calldata view of the `refundUnprocessedDeposit` operation arguments.
  // TODO(processor-tip): add `uint256 processorTip;` when the field is added to the public function
  // signature and the noir-circuit public inputs. Keep field order in sync with `ITEEPortal.refundUnprocessedDeposit`.
  struct RefundUnprocessedDepositArgs {
    address recipient;
    uint256 amount;
    bytes32 siloedNullifier;
    bytes32 messageHash;
    uint256 messageLeafIndex;
    bytes32[] inboxSiblingPath;
    bytes proof;
    bytes teeSignature;
  }

  /// @notice Return the 4-byte operation selector at the start of `_processData`.
  function selectorOf(bytes calldata _processData) internal pure returns (bytes4) {
    require(_processData.length >= 4, ProcessDataTooShort());
    return bytes4(_processData[:4]);
  }

  /// @notice Reinterpret `_processData[4:]` as the calldata-encoded arguments of `withdraw`.
  function parseWithdraw(bytes calldata _processData) internal pure returns (WithdrawArgs calldata args) {
    bytes calldata payload = _processData[4:];
    assembly {
      args := payload.offset
    }
  }

  /// @notice Reinterpret `_processData[4:]` as the calldata-encoded arguments of `refundWithdrawal`.
  function parseRefundWithdrawal(bytes calldata _processData)
    internal
    pure
    returns (RefundWithdrawalArgs calldata args)
  {
    bytes calldata payload = _processData[4:];
    assembly {
      args := payload.offset
    }
  }

  /// @notice Reinterpret `_processData[4:]` as the calldata-encoded arguments of `refundFrozenNotes`.
  function parseRefundFrozenNotes(bytes calldata _processData)
    internal
    pure
    returns (RefundFrozenNotesArgs calldata args)
  {
    bytes calldata payload = _processData[4:];
    assembly {
      args := payload.offset
    }
  }

  /// @notice Reinterpret `_processData[4:]` as the calldata-encoded arguments of `refundFrozenDeposit`.
  function parseRefundFrozenDeposit(bytes calldata _processData)
    internal
    pure
    returns (RefundFrozenDepositArgs calldata args)
  {
    bytes calldata payload = _processData[4:];
    assembly {
      args := payload.offset
    }
  }

  /// @notice Reinterpret `_processData[4:]` as the calldata-encoded arguments of `refundUnprocessedDeposit`.
  function parseRefundUnprocessedDeposit(bytes calldata _processData)
    internal
    pure
    returns (RefundUnprocessedDepositArgs calldata args)
  {
    bytes calldata payload = _processData[4:];
    assembly {
      args := payload.offset
    }
  }
}
