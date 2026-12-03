// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {ITeeRegistry} from "@core/interfaces/ITeeRegistry.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";

library EnclaveKeys {
  function keys(bytes32 _pubKeyX, bytes32 _pubKeyY, bytes memory _notePubKey, bytes memory _encPubKey)
    internal
    pure
    returns (ITeeRegistry.EnclaveKey[] memory keys_)
  {
    ITeeRegistry.EnclaveKey[] memory keys = new ITeeRegistry.EnclaveKey[](3);
    keys[0] = ITeeRegistry.EnclaveKey({
      role: OxideConstants.ENCLAVE_KEY_ROLE_L1_SIGNING,
      algorithm: OxideConstants.ENCLAVE_KEY_ALG_SECP256K1_ECDSA,
      key: abi.encodePacked(_pubKeyX, _pubKeyY)
    });
    keys[1] = ITeeRegistry.EnclaveKey({
      role: OxideConstants.ENCLAVE_KEY_ROLE_NOTE_SIGNING,
      algorithm: OxideConstants.ENCLAVE_KEY_ALG_ECDSA_P384_SHA384,
      key: _notePubKey
    });
    keys[2] = ITeeRegistry.EnclaveKey({
      role: OxideConstants.ENCLAVE_KEY_ROLE_ENCRYPTION,
      algorithm: OxideConstants.ENCLAVE_KEY_ALG_HPKE_MLKEM1024_P384_SHA384_AES256GCM,
      key: _encPubKey
    });
    keys_ = keys;
  }

  function fillerEncryptionKey(bytes32 _x, bytes32 _y) internal pure returns (bytes memory) {
    return abi.encodePacked(new bytes(1568), uint8(0x04), fillerP384NoteKey(_x, _y));
  }

  function fillerP384NoteKey(bytes32 _x, bytes32 _y) internal pure returns (bytes memory) {
    return abi.encodePacked(_x, bytes16(_x), _y, bytes16(_y));
  }

  function userData(ITeeRegistry.EnclaveKey[] memory _keys) internal pure returns (bytes32) {
    bytes memory packed = abi.encodePacked(bytes12("oxide-tee/v2"));
    for (uint256 i = 0; i < _keys.length; i++) {
      packed = abi.encodePacked(packed, _keys[i].role, _keys[i].algorithm, uint16(_keys[i].key.length), _keys[i].key);
    }
    return sha256(packed);
  }

  function teeId(bytes32 _pubKeyX, bytes32 _pubKeyY) internal pure returns (bytes32) {
    return bytes32(uint256(uint160(uint256(keccak256(abi.encodePacked(_pubKeyX, _pubKeyY))))));
  }
}
