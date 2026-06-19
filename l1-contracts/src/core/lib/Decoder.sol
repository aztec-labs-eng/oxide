// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {ITEEPortal} from "../interfaces/ITEEPortal.sol";

/**
 * @title Decoder
 * @notice Parser for the opaque `_processData` blob the Pool hands to `TEEPortal.processWithdrawal`.
 *         Each operation's blob is `<4-byte selector> || abi.encode(<op args struct>)` — the same layout
 *         a direct call to that operation would produce. The parse functions return a calldata
 *         view into the caller's `_processData`, so args reach `_runWithdraw` / `_runRefundWithdrawal`
 *         without any intermediate memory allocation or copy.
 * @dev Each `<Op>Args` struct is the single argument of the corresponding public
 *      `ITEEPortal.<op>` entrypoint. Standard ABI encoding places an offset word before
 *      the tuple body, and the parse helpers return a calldata view into that tuple body.
 */
library Decoder {
  /// @notice Raised when `_processData` is too short to even contain an operation selector.
  error ProcessDataTooShort();

  /// @notice Return the 4-byte operation selector at the start of `_processData`.
  function selectorOf(bytes calldata _processData) internal pure returns (bytes4) {
    require(_processData.length >= 4, ProcessDataTooShort());
    return bytes4(_processData[:4]);
  }

  /// @notice Reinterpret `_processData[4:]` as the calldata-encoded arguments of `withdraw`.
  function parseWithdraw(bytes calldata _processData) internal pure returns (ITEEPortal.WithdrawArgs calldata args) {
    bytes calldata payload = _processData[4:];
    assembly {
      args := add(payload.offset, calldataload(payload.offset))
    }
  }

  /// @notice Reinterpret `_processData[4:]` as the calldata-encoded arguments of `refundWithdrawal`.
  function parseRefundWithdrawal(bytes calldata _processData)
    internal
    pure
    returns (ITEEPortal.RefundWithdrawalArgs calldata args)
  {
    bytes calldata payload = _processData[4:];
    assembly {
      args := add(payload.offset, calldataload(payload.offset))
    }
  }

  /// @notice Reinterpret `_processData[4:]` as the calldata-encoded arguments of `refundFrozenNotes`.
  function parseRefundFrozenNotes(bytes calldata _processData)
    internal
    pure
    returns (ITEEPortal.RefundFrozenNotesArgs calldata args)
  {
    bytes calldata payload = _processData[4:];
    assembly {
      args := add(payload.offset, calldataload(payload.offset))
    }
  }

  /// @notice Reinterpret `_processData[4:]` as the calldata-encoded arguments of `refundFrozenDeposit`.
  function parseRefundFrozenDeposit(bytes calldata _processData)
    internal
    pure
    returns (ITEEPortal.RefundFrozenDepositArgs calldata args)
  {
    bytes calldata payload = _processData[4:];
    assembly {
      args := add(payload.offset, calldataload(payload.offset))
    }
  }

  /// @notice Reinterpret `_processData[4:]` as the calldata-encoded arguments of `refundUnprocessedDeposit`.
  function parseRefundUnprocessedDeposit(bytes calldata _processData)
    internal
    pure
    returns (ITEEPortal.RefundUnprocessedDepositArgs calldata args)
  {
    bytes calldata payload = _processData[4:];
    assembly {
      args := add(payload.offset, calldataload(payload.offset))
    }
  }

  /// @notice Reinterpret `_claimData[4:]` as the calldata-encoded arguments of a withdraw-shape
  ///         prover claim.
  function parseProverClaimWithdraw(bytes calldata _claimData)
    internal
    pure
    returns (ITEEPortal.ProverClaimArgs calldata args)
  {
    bytes calldata payload = _claimData[4:];
    assembly {
      args := add(payload.offset, calldataload(payload.offset))
    }
  }

  /// @notice Reinterpret `_claimData[4:]` as the calldata-encoded arguments of a refundWithdrawal-
  ///         shape prover claim. Carries a `frozenPath` so the Portal can verify membership
  ///         against the freeze-time epoch out-hash for messages from the freeze epoch.
  function parseProverClaimRefundWithdrawal(bytes calldata _claimData)
    internal
    pure
    returns (ITEEPortal.ProverClaimRefundWithdrawalArgs calldata args)
  {
    bytes calldata payload = _claimData[4:];
    assembly {
      args := add(payload.offset, calldataload(payload.offset))
    }
  }
}
