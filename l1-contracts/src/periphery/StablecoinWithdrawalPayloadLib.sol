// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Aztec Labs.
pragma solidity >=0.8.27;

import {Errors} from "@periphery/Errors.sol";

library StablecoinWithdrawalPayloadLib {
  uint256 internal constant USER_PAYLOAD_BYTES = 101;

  uint8 internal constant ROUTE_USDC = 0;
  uint8 internal constant ROUTE_USDT = 1;
  uint8 internal constant ROUTE_DAI = 2;

  struct UserPayload {
    uint8 route;
    address recipient;
    uint256 daiForGas;
    uint256 minOut;
    bytes32 recoveryCommitment;
    uint256 relayerTip;
  }

  function decode(bytes calldata _userPayload) internal pure returns (UserPayload memory payload) {
    require(_userPayload.length == USER_PAYLOAD_BYTES, Errors.StablecoinWithdrawalExecutor__InvalidUserPayload());
    assembly ("memory-safe") {
      let head := calldataload(_userPayload.offset)
      mstore(payload, shr(248, head))
      mstore(add(payload, 0x20), shr(96, shl(8, head)))
      mstore(add(payload, 0x40), shr(128, calldataload(add(_userPayload.offset, 21))))
      mstore(add(payload, 0x60), shr(128, calldataload(add(_userPayload.offset, 37))))
      mstore(add(payload, 0x80), calldataload(add(_userPayload.offset, 53)))
      mstore(add(payload, 0xa0), shr(128, calldataload(add(_userPayload.offset, 85))))
    }
  }
}
