// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

interface ITeeRegistry {
  struct EnclaveKey {
    uint8 role;
    uint8 algorithm;
    bytes key;
  }

  function PCR0_HASH() external view returns (bytes32);

  function ROLLUP_VERSION() external view returns (uint256);

  function verifyTeeCACert(bytes calldata _cert, bytes32 _parentCertHash) external returns (bytes32 certHash);

  function verifyTeeClientCert(bytes calldata _cert, bytes32 _parentCertHash) external returns (bytes32 certHash);

  function verifyTeeAttestationHash(bytes calldata _attestationTbs) external returns (bytes32 attestationTbsKeccak);

  function verifyTeeAttestationSig(bytes32 _attestationTbsKeccak, bytes calldata _signature, bytes32 _leafCertHash)
    external;

  function registerTee(bytes calldata _attestationTbs, bytes calldata _signature, EnclaveKey[] calldata _keys)
    external
    returns (bytes32 teeId, bytes32 key, uint256 index);

  function isTeeRegistered(bytes32 _teeId) external view returns (bool);

  function teeKey(bytes32 _teeId, uint8 _role) external view returns (uint8 algorithm, bytes memory key);

  function teeKeyAlgorithm(bytes32 _teeId, uint8 _role) external view returns (uint8 algorithm);
}
