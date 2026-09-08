// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {IOxidePortal} from "../interfaces/IOxidePortal.sol";
import {Errors} from "@core/lib/Errors.sol";

/**
 * @title Decoder
 * @notice Reads the operation blob the Pool hands to `OxidePortal.processWithdrawal`.
 * @dev A blob is `<4-byte selector> || abi.encode(<op args struct>)`, the same bytes a direct call to that
 *      operation would carry. Each `<Op>Args` struct is the single argument of its entrypoint, so the encoding
 *      puts an offset word before the tuple body; the parse helpers follow that offset and return a calldata
 *      pointer to the body, which keeps the arguments out of memory entirely.
 */
library Decoder {
  /// @notice Operation selector at the front of the blob.
  /// @param _processData The operation blob.
  /// @return The 4-byte selector.
  function selectorOf(bytes calldata _processData) internal pure returns (bytes4) {
    require(_processData.length >= 4, Errors.Decoder__ProcessDataTooShort());
    return bytes4(_processData[:4]);
  }

  /// @notice Read the blob as `withdraw` arguments.
  /// @param _processData The operation blob.
  /// @return args Calldata view of the arguments.
  function parseWithdraw(bytes calldata _processData) internal pure returns (IOxidePortal.WithdrawArgs calldata args) {
    bytes calldata payload = _processData[4:];
    assembly {
      args := add(payload.offset, calldataload(payload.offset))
    }
  }

  /// @notice Read the blob as `refundFrozenNotes` arguments.
  /// @param _processData The operation blob.
  /// @return args Calldata view of the arguments.
  function parseRefundFrozenNotes(bytes calldata _processData)
    internal
    pure
    returns (IOxidePortal.RefundFrozenNotesArgs calldata args)
  {
    bytes calldata payload = _processData[4:];
    assembly {
      args := add(payload.offset, calldataload(payload.offset))
    }
  }

  /// @notice Read the blob as `refundFrozenDeposit` arguments.
  /// @param _processData The operation blob.
  /// @return args Calldata view of the arguments.
  function parseRefundFrozenDeposit(bytes calldata _processData)
    internal
    pure
    returns (IOxidePortal.RefundFrozenDepositArgs calldata args)
  {
    bytes calldata payload = _processData[4:];
    assembly {
      args := add(payload.offset, calldataload(payload.offset))
    }
  }

  /// @notice Read the blob as `refundUnprocessedDeposit` arguments.
  /// @param _processData The operation blob.
  /// @return args Calldata view of the arguments.
  function parseRefundUnprocessedDeposit(bytes calldata _processData)
    internal
    pure
    returns (IOxidePortal.RefundUnprocessedDepositArgs calldata args)
  {
    bytes calldata payload = _processData[4:];
    assembly {
      args := add(payload.offset, calldataload(payload.offset))
    }
  }

  /// @notice Read the blob as the arguments of a withdrawal-shaped prover claim.
  /// @param _claimData The claim blob.
  /// @return args Calldata view of the arguments.
  function parseProverClaimWithdraw(bytes calldata _claimData)
    internal
    pure
    returns (IOxidePortal.ProverClaimArgs calldata args)
  {
    bytes calldata payload = _claimData[4:];
    assembly {
      args := add(payload.offset, calldataload(payload.offset))
    }
  }
}
