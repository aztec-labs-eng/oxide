// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {IOxidePortal} from "../interfaces/IOxidePortal.sol";
import {Errors} from "@core/lib/Errors.sol";

library Decoder {
  function selectorOf(bytes calldata _processData) internal pure returns (bytes4) {
    require(_processData.length >= 4, Errors.Decoder__ProcessDataTooShort());
    return bytes4(_processData[:4]);
  }

  function parseWithdraw(bytes calldata _processData) internal pure returns (IOxidePortal.WithdrawArgs calldata args) {
    bytes calldata payload = _processData[4:];
    assembly {
      args := add(payload.offset, calldataload(payload.offset))
    }
  }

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
