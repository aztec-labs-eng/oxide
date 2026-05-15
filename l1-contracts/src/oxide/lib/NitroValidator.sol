// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {ICertManager} from "@nitro-validator/ICertManager.sol";
import {Sha2Ext} from "@nitro-validator/Sha2Ext.sol";
import {CborDecode, CborElement, LibCborElement} from "@nitro-validator/CborDecode.sol";
import {ECDSA384Curve} from "@nitro-validator/ECDSA384Curve.sol";
import {ECDSA384Jacobian} from "@oxide/lib/ECDSA384Jacobian.sol";
import {LibBytes} from "@nitro-validator/LibBytes.sol";
import {CertManager as OxideCertManager} from "@oxide/lib/CertManager.sol";

// Forked from lib/nitro-validator/src/NitroValidator.sol. Divergences from upstream:
//   1. `_verifySignature` calls into `ECDSA384Jacobian.verify` (the COSE-Sign1 attestation
//      verify) instead of solarity's affine `ECDSA384.verify`.
//   2. Two new staging entry points — `verifyAttestationHash` (SHA-384) and
//      `verifyAttestationSignature` (ECDSA against a cached leaf cert pubkey) — let callers split
//      the COSE attestation verify across two transactions so each stays under the ~16.78M osaka
//      per-tx limit.
//   3. `validateAttestation` short-circuits past SHA-384 + COSE-ECDSA when the staged leaf hash
//      equals `keccak256(embedded leaf cert)`. The equality binding is essential — without it
//      anyone holding any AWS-chained leaf key could sign an arbitrary TBS (with attacker-chosen
//      PCR0 / user_data but a different enclave's leaf embedded) and bypass the inline check.
// Pair with the oxide-forked CertManager to keep all P-384 verifies on the Jacobian path.

contract NitroValidator {
    using LibBytes for bytes;
    using CborDecode for bytes;
    using LibCborElement for CborElement;

    bytes32 public constant ATTESTATION_TBS_PREFIX = 0x63ce814bd924c1ef12c43686e4cbf48ed1639a78387b0570c23ca921e8ce071c; // keccak256(hex"846a5369676e61747572653144a101382240")
    bytes32 public constant ATTESTATION_DIGEST = 0x501a3a7a4e0cf54b03f2488098bdd59bc1c2e8d741a300d6b25926d531733fef; // keccak256("SHA384")

    bytes32 public constant CERTIFICATE_KEY = 0x925cec779426f44d8d555e01d2683a3a765ce2fa7562ca7352aeb09dfc57ea6a; // keccak256(bytes("certificate"))
    bytes32 public constant PUBLIC_KEY_KEY = 0xc7b28019ccfdbd30ffc65951d94bb85c9e2b8434111a000b5afd533ce65f57a4; // keccak256(bytes("public_key"))
    bytes32 public constant MODULE_ID_KEY = 0x8ce577cf664c36ba5130242bf5790c2675e9f4e6986a842b607821bee25372ee; // keccak256(bytes("module_id"))
    bytes32 public constant TIMESTAMP_KEY = 0x4ebf727c48eac2c66272456b06a885c5cc03e54d140f63b63b6fd10c1227958e; // keccak256(bytes("timestamp"))
    bytes32 public constant USER_DATA_KEY = 0x5e4ea5393e4327b3014bc32f2264336b0d1ee84a4cfd197c8ad7e1e16829a16a; // keccak256(bytes("user_data"))
    bytes32 public constant CABUNDLE_KEY = 0x8a8cb7aa1da17ada103546ae6b4e13ccc2fafa17adf5f93925e0a0a4e5681a6a; // keccak256(bytes("cabundle"))
    bytes32 public constant DIGEST_KEY = 0x682a7e258d80bd2421d3103cbe71e3e3b82138116756b97b8256f061dc2f11fb; // keccak256(bytes("digest"))
    bytes32 public constant NONCE_KEY = 0x7ab1577440dd7bedf920cb6de2f9fc6bf7ba98c78c85a3fa1f8311aac95e1759; // keccak256(bytes("nonce"))
    bytes32 public constant PCRS_KEY = 0x61585f8bc67a4b6d5891a4639a074964ac66fc2241dc0b36c157dc101325367a; // keccak256(bytes("pcrs"))

    struct Ptrs {
        CborElement moduleID;
        uint64 timestamp;
        CborElement digest;
        CborElement[] pcrs;
        CborElement cert;
        CborElement[] cabundle;
        CborElement publicKey;
        CborElement userData;
        CborElement nonce;
    }

    ICertManager public immutable certManager;

    /// @notice Caches set by the staging entry points. Keyed by `keccak256(attestationTbs)`.
    ///         `validateAttestation` short-circuits past SHA-384 + COSE-ECDSA when both are set.
    /// @dev Split into two stages because under EIP-7883 (osaka) a single tx can't hold both:
    ///      ECDSA-P384 (Jacobian) is ~11.5M, SHA-384 over a ~3-5KB TBS is another ~6-10M. The
    ///      ~16.78M osaka per-tx limit forces them apart.
    ///
    ///      `verifiedAttestationLeaf` stores WHICH leaf cert hash signed the TBS, not just a
    ///      bool. `validateAttestation` requires it to equal `keccak256(embedded leaf cert)` so
    ///      the staged signature is bound to the leaf actually present in the TBS — otherwise an
    ///      attacker holding any AWS-issued leaf key could sign an arbitrary TBS (with PCR0 +
    ///      user_data of their choosing, but embedded cert from a different enclave) and bypass
    ///      the COSE signature check on `registerTee`.
    mapping(bytes32 attestationTbsKeccak => bytes sha384Hash) public attestationSha384;
    mapping(bytes32 attestationTbsKeccak => bytes32 leafCertHash) public verifiedAttestationLeaf;

    event AttestationHashStaged(bytes32 indexed attestationTbsKeccak);
    event AttestationSignatureVerified(bytes32 indexed attestationTbsKeccak, bytes32 indexed leafCertHash);

    constructor(ICertManager _certManager) {
        certManager = _certManager;
    }

    /**
     * @notice Stage 1 of the staged attestation verify: compute and cache SHA-384(attestationTbs).
     *
     * @dev SHA-384 in Solidity costs ~2K gas per 128-byte block; over a typical AWS Nitro
     *      attestation TBS (~3-5KB) that's ~6-10M gas alone, so we isolate it from the ECDSA verify
     *      to keep each staging tx under the ~16.78M osaka limit.
     */
    function verifyAttestationHash(bytes calldata attestationTbs) external returns (bytes32 attestationTbsKeccak) {
        bytes memory hash = Sha2Ext.sha384(attestationTbs, 0, attestationTbs.length);
        attestationTbsKeccak = keccak256(attestationTbs);
        attestationSha384[attestationTbsKeccak] = hash;
        emit AttestationHashStaged(attestationTbsKeccak);
    }

    /**
     * @notice Stage 2: verify the COSE-Sign1 ECDSA signature against the SHA-384 hash that was
     *         staged in `verifyAttestationHash`, using the leaf cert's cached pubkey.
     *
     * @dev `attestationTbsKeccak` is whatever `verifyAttestationHash` returned (`keccak256(tbs)`).
     *      Trusting it as a plain `bytes32` is safe — it only lets the caller select a previously
     *      staged hash. The hash itself was bound to a specific TBS by `verifyAttestationHash`.
     *      `validateAttestation` later re-derives the same key from the actual TBS bytes via
     *      `keccak256(tbs)` to confirm the same TBS is being used.
     *
     *      `leafCertHash` is recorded in `verifiedAttestationLeaf` so `validateAttestation` can
     *      check it against the leaf cert embedded in the TBS — without that binding, a holder of
     *      any AWS-chained leaf key could sign an arbitrary TBS whose embedded cert is a
     *      different (also-chained) leaf, then bypass the inline COSE verify.
     *
     *      Reject CA certs explicitly — Nitro COSE-Sign1 is always signed by the enclave leaf
     *      (client cert). Catching this here makes it impossible to stage a binding with a CA's
     *      cached pubkey.
     */
    function verifyAttestationSignature(
        bytes32 attestationTbsKeccak,
        bytes calldata signature,
        bytes32 leafCertHash
    ) external {
        bytes memory hash = attestationSha384[attestationTbsKeccak];
        require(hash.length == 48, "tbs hash not staged");

        ICertManager.VerifiedCert memory leaf = OxideCertManager(address(certManager)).getVerified(leafCertHash);
        require(leaf.pubKey.length > 0, "leaf cert not verified");
        require(!leaf.ca, "expected client cert, not CA");
        require(leaf.notAfter >= block.timestamp, "leaf cert expired");

        _verifySignature(leaf.pubKey, hash, signature);

        verifiedAttestationLeaf[attestationTbsKeccak] = leafCertHash;
        emit AttestationSignatureVerified(attestationTbsKeccak, leafCertHash);
    }

    function decodeAttestationTbs(bytes memory attestation)
        external
        pure
        returns (bytes memory attestationTbs, bytes memory signature)
    {
        uint256 offset = 1;
        if (attestation[0] == 0xD2) {
            offset = 2;
        }

        CborElement protectedPtr = attestation.byteStringAt(offset);
        CborElement unprotectedPtr = attestation.nextMap(protectedPtr);
        CborElement payloadPtr = attestation.nextByteString(unprotectedPtr);
        CborElement signaturePtr = attestation.nextByteString(payloadPtr);

        uint256 rawProtectedLength = protectedPtr.end() - offset;
        uint256 rawPayloadLength = payloadPtr.end() - unprotectedPtr.end();
        bytes memory rawProtectedBytes = attestation.slice(offset, rawProtectedLength);
        bytes memory rawPayloadBytes = attestation.slice(unprotectedPtr.end(), rawPayloadLength);
        attestationTbs =
            _constructAttestationTbs(rawProtectedBytes, rawProtectedLength, rawPayloadBytes, rawPayloadLength);
        signature = attestation.slice(signaturePtr.start(), signaturePtr.length());
    }

    function validateAttestation(bytes memory attestationTbs, bytes memory signature) public returns (Ptrs memory) {
        Ptrs memory ptrs = _parseAttestation(attestationTbs);

        require(ptrs.moduleID.length() > 0, "no module id");
        require(ptrs.timestamp > 0, "no timestamp");
        require(ptrs.cabundle.length > 0, "no cabundle");
        require(attestationTbs.keccak(ptrs.digest) == ATTESTATION_DIGEST, "invalid digest");
        require(1 <= ptrs.pcrs.length && ptrs.pcrs.length <= 32, "invalid pcrs");
        require(
            ptrs.publicKey.isNull() || (1 <= ptrs.publicKey.length() && ptrs.publicKey.length() <= 1024),
            "invalid pub key"
        );
        require(ptrs.userData.isNull() || (ptrs.userData.length() <= 512), "invalid user data");
        require(ptrs.nonce.isNull() || (ptrs.nonce.length() <= 512), "invalid nonce");

        for (uint256 i = 0; i < ptrs.pcrs.length; i++) {
            require(
                ptrs.pcrs[i].length() == 32 || ptrs.pcrs[i].length() == 48 || ptrs.pcrs[i].length() == 64, "invalid pcr"
            );
        }

        bytes memory cert = attestationTbs.slice(ptrs.cert);
        bytes[] memory cabundle = new bytes[](ptrs.cabundle.length);
        for (uint256 i = 0; i < ptrs.cabundle.length; i++) {
            require(1 <= ptrs.cabundle[i].length() && ptrs.cabundle[i].length() <= 1024, "invalid cabundle cert");
            cabundle[i] = attestationTbs.slice(ptrs.cabundle[i]);
        }

        ICertManager.VerifiedCert memory parent = verifyCertBundle(cert, cabundle);

        // Short-circuit if the COSE signature was already staged via `verifyAttestationSignature`
        // AND the staged-leaf hash matches the leaf cert embedded in this TBS — without that
        // equality check, an attacker holding any AWS-chained leaf key could sign an arbitrary
        // TBS (with attacker-chosen user_data / PCR0 but a different enclave's leaf embedded) and
        // bypass the inline COSE verify below.
        if (verifiedAttestationLeaf[keccak256(attestationTbs)] != keccak256(cert)) {
            bytes memory hash = Sha2Ext.sha384(attestationTbs, 0, attestationTbs.length);
            _verifySignature(parent.pubKey, hash, signature);
        }

        return ptrs;
    }

    function verifyCertBundle(bytes memory certificate, bytes[] memory cabundle)
        internal
        returns (ICertManager.VerifiedCert memory)
    {
        bytes32 parentHash;
        for (uint256 i = 0; i < cabundle.length; i++) {
            parentHash = certManager.verifyCACert(cabundle[i], parentHash);
        }
        return certManager.verifyClientCert(certificate, parentHash);
    }

    function _constructAttestationTbs(
        bytes memory rawProtectedBytes,
        uint256 rawProtectedLength,
        bytes memory rawPayloadBytes,
        uint256 rawPayloadLength
    ) internal pure returns (bytes memory attestationTbs) {
        attestationTbs = new bytes(13 + rawProtectedLength + rawPayloadLength);
        attestationTbs[0] = bytes1(uint8(4 << 5 | 4)); // Outer: 4-length array
        attestationTbs[1] = bytes1(uint8(3 << 5 | 10)); // Context: 10-length string
        attestationTbs[12 + rawProtectedLength] = bytes1(uint8(2 << 5)); // ExternalAAD: 0-length bytes

        string memory sig = "Signature1";
        uint256 dest;
        uint256 sigSrc;
        uint256 protectedSrc;
        uint256 payloadSrc;
        assembly {
            dest := add(attestationTbs, 32)
            sigSrc := add(sig, 32)
            protectedSrc := add(rawProtectedBytes, 32)
            payloadSrc := add(rawPayloadBytes, 32)
        }

        LibBytes.memcpy(dest + 2, sigSrc, 10);
        LibBytes.memcpy(dest + 12, protectedSrc, rawProtectedLength);
        LibBytes.memcpy(dest + 13 + rawProtectedLength, payloadSrc, rawPayloadLength);
    }

    function _parseAttestation(bytes memory attestationTbs) internal pure returns (Ptrs memory) {
        require(attestationTbs.keccak(0, 18) == ATTESTATION_TBS_PREFIX, "invalid attestation prefix");

        CborElement payload = attestationTbs.byteStringAt(18);
        CborElement current = attestationTbs.mapAt(payload.start());

        Ptrs memory ptrs;
        uint256 end = payload.end();
        while (current.end() < end) {
            // Break marker (0xFF) terminates indefinite-length maps
            if (uint8(attestationTbs[current.end()]) == 0xff) break;
            current = attestationTbs.nextTextString(current);
            bytes32 keyHash = attestationTbs.keccak(current);
            if (keyHash == MODULE_ID_KEY) {
                current = attestationTbs.nextTextString(current);
                ptrs.moduleID = current;
            } else if (keyHash == DIGEST_KEY) {
                current = attestationTbs.nextTextString(current);
                ptrs.digest = current;
            } else if (keyHash == CERTIFICATE_KEY) {
                current = attestationTbs.nextByteString(current);
                ptrs.cert = current;
            } else if (keyHash == PUBLIC_KEY_KEY) {
                current = attestationTbs.nextByteStringOrNull(current);
                ptrs.publicKey = current;
            } else if (keyHash == USER_DATA_KEY) {
                current = attestationTbs.nextByteStringOrNull(current);
                ptrs.userData = current;
            } else if (keyHash == NONCE_KEY) {
                current = attestationTbs.nextByteStringOrNull(current);
                ptrs.nonce = current;
            } else if (keyHash == TIMESTAMP_KEY) {
                current = attestationTbs.nextPositiveInt(current);
                ptrs.timestamp = uint64(current.value());
            } else if (keyHash == CABUNDLE_KEY) {
                current = attestationTbs.nextArray(current);
                ptrs.cabundle = new CborElement[](current.value());
                for (uint256 i = 0; i < ptrs.cabundle.length; i++) {
                    current = attestationTbs.nextByteString(current);
                    ptrs.cabundle[i] = current;
                }
            } else if (keyHash == PCRS_KEY) {
                current = attestationTbs.nextMap(current);
                ptrs.pcrs = new CborElement[](current.value());
                for (uint256 i = 0; i < ptrs.pcrs.length; i++) {
                    current = attestationTbs.nextPositiveInt(current);
                    uint256 key = current.value();
                    require(key < ptrs.pcrs.length, "invalid pcr key value");
                    require(CborElement.unwrap(ptrs.pcrs[key]) == 0, "duplicate pcr key");
                    current = attestationTbs.nextByteString(current);
                    ptrs.pcrs[key] = current;
                }
            } else {
                revert("invalid attestation key");
            }
        }

        return ptrs;
    }

    // The single divergence from upstream: Jacobian-coords verify, ~4.5× cheaper under osaka.
    function _verifySignature(bytes memory pubKey, bytes memory hash, bytes memory sig) internal view {
        ECDSA384Jacobian.Parameters memory params = ECDSA384Jacobian.Parameters({
            a: ECDSA384Curve.CURVE_A,
            b: ECDSA384Curve.CURVE_B,
            gx: ECDSA384Curve.CURVE_GX,
            gy: ECDSA384Curve.CURVE_GY,
            p: ECDSA384Curve.CURVE_P,
            n: ECDSA384Curve.CURVE_N,
            lowSmax: ECDSA384Curve.CURVE_LOW_S_MAX
        });
        require(ECDSA384Jacobian.verify(params, hash, sig, pubKey), "invalid sig");
    }
}
