// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {ITeeRegistry} from "@core/interfaces/ITeeRegistry.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {TEERegistrationLib} from "@core/lib/TEERegistrationLib.sol";

library EnclaveKeys {
  function lmsSecp256k1AndP256(
    bytes memory _lmsKey,
    bytes32 _pubKeyX,
    bytes32 _pubKeyY,
    bytes32 _encPubKeyX,
    bytes32 _encPubKeyY
  ) internal pure returns (ITeeRegistry.EnclaveKey[] memory keys) {
    keys = new ITeeRegistry.EnclaveKey[](3);
    keys[0] = ITeeRegistry.EnclaveKey({
      role: OxideConstants.ENCLAVE_KEY_ROLE_L1_SIGNING,
      algorithm: TEERegistrationLib.ENCLAVE_KEY_ALG_LMS_SHA256_M24_H20_W4,
      key: _lmsKey
    });
    keys[1] = ITeeRegistry.EnclaveKey({
      role: OxideConstants.ENCLAVE_KEY_ROLE_NOTE_SIGNING,
      algorithm: OxideConstants.ENCLAVE_KEY_ALG_SECP256K1_ECDSA,
      key: abi.encodePacked(_pubKeyX, _pubKeyY)
    });
    keys[2] = ITeeRegistry.EnclaveKey({
      role: OxideConstants.ENCLAVE_KEY_ROLE_ENCRYPTION,
      algorithm: OxideConstants.ENCLAVE_KEY_ALG_HPKE_P256_SHA256_AES128GCM,
      key: abi.encodePacked(_encPubKeyX, _encPubKeyY)
    });
  }

  function userData(ITeeRegistry.EnclaveKey[] memory _keys) internal pure returns (bytes32) {
    bytes memory packed = abi.encodePacked(bytes12("oxide-tee/v2"));
    for (uint256 i = 0; i < _keys.length; i++) {
      packed = abi.encodePacked(packed, _keys[i].role, _keys[i].algorithm, uint16(_keys[i].key.length), _keys[i].key);
    }
    return sha256(packed);
  }

  function teeId(bytes memory _lmsKey) internal pure returns (bytes32) {
    return bytes32(uint256(uint160(uint256(keccak256(_lmsKey)))));
  }
}
