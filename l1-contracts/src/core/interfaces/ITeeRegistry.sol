// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/**
 * @title ITeeRegistry
 * @notice A central registry for the rollup: it records Nitro PCR0 measurements and links signers to them. Portals
 *         use it to verify the signatures they receive.
 */
interface ITeeRegistry {
  /// @notice Add a PCR0 measurement to the allow-list. Owner only. Approval is permanent: no function removes a
  ///         measurement, so a TEE that registers under it stays active forever.
  function approveTeePcr0(bytes32 _pcr0Hash) external;

  /// @notice Stage Nitro CA certificate verification in a separate transaction. Call once per cabundle
  ///         intermediate, in root-to-leaf order, so the eventual `registerTee` stays below the block gas limit.
  function verifyTeeCACert(bytes calldata _cert, bytes32 _parentCertHash) external returns (bytes32 certHash);

  /// @notice Stage the per-attestation leaf (enclave) certificate. Requires every cabundle intermediate to be
  ///         staged first. `_parentCertHash` is `keccak256` of the last cabundle entry.
  function verifyTeeClientCert(bytes calldata _cert, bytes32 _parentCertHash) external returns (bytes32 certHash);

  /// @notice Step 1 of the attestation verification: compute and cache SHA-384(attestationTbs). Pass the returned
  ///         hash to `verifyTeeAttestationSig` next.
  function verifyTeeAttestationHash(bytes calldata _attestationTbs) external returns (bytes32 attestationTbsKeccak);

  /// @notice Step 2 of the attestation verification: verify the ECDSA-P384 signature over the staged SHA-384 hash
  ///         with the leaf cert's public key. Requires `verifyTeeAttestationHash` and `verifyTeeClientCert` to have
  ///         run first.
  function verifyTeeAttestationSig(bytes32 _attestationTbsKeccak, bytes calldata _signature, bytes32 _leafCertHash)
    external;

  /// @notice Permissionlessly register a TEE whose Nitro attestation proves an approved PCR0. Sends the signer to
  ///         the L2 mirror in one L1→L2 message, and returns that message's key and its leaf index in the inbox
  ///         tree.
  function registerTee(
    bytes calldata _attestationTbs,
    bytes calldata _signature,
    bytes32 _teePubKeyX,
    bytes32 _teePubKeyY,
    bytes32 _encPubKeyX,
    bytes32 _encPubKeyY
  ) external returns (bytes32 key, uint256 index);

  /// @notice Return true when `_tee` is registered under an approved PCR0.
  function isTeeActive(address _tee) external view returns (bool);
}
