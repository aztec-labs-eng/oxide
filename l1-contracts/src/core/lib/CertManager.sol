// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Sha2Ext} from "@nitro-validator/Sha2Ext.sol";
import {Asn1Decode, Asn1Ptr, LibAsn1Ptr} from "./Asn1Decode.sol";
import {ECDSA384Curve} from "@nitro-validator/ECDSA384Curve.sol";
import {ECDSA384Jacobian} from "./ECDSA384Jacobian.sol";
import {LibBytes} from "@nitro-validator/LibBytes.sol";
import {ICertManager} from "@nitro-validator/ICertManager.sol";

// Forked from lib/nitro-validator/src/CertManager.sol, which is itself adapted from
// https://github.com/marlinprotocol/NitroProver/blob/f1d368d1f172ad3a55cd2aaaa98ad6a6e7dcde9d/src/CertManager.sol
//
// Three divergences from upstream:
//   - `_verifySignature` uses `ECDSA384Jacobian.verify` rather than solarity's affine `ECDSA384.verify`. Under
//     EIP-7883 that takes one P-384 verify from ~50.9M to ~11.5M gas.
//   - `Asn1Decode` is the vendored copy, whose `uint384At` handles a signature component shorter than 48 bytes.
//   - `getVerified` is added, so `NitroValidator` can look a certificate up by hash.
// Every other function body matches upstream and the AWS Nitro root constants are preserved verbatim.

/// @title CertManager
/// @notice Store of verified X.509 certificates, chained back to the AWS Nitro root certificate.
/// @dev Revocation is not supported: a verified certificate stays verified until it expires.
contract CertManager is ICertManager {
  using Asn1Decode for bytes;
  using LibAsn1Ptr for Asn1Ptr;
  using LibBytes for bytes;

  /// @notice Emitted the first time a certificate is verified.
  /// @param certHash `keccak256` of the DER certificate.
  event CertVerified(bytes32 indexed certHash);

  /// @notice `keccak256` of the AWS Nitro root certificate. Held as constants rather than stored, to keep the
  ///         contract small.
  bytes32 public constant ROOT_CA_CERT_HASH = 0x311d96fcd5c5e0ccf72ef548e2ea7d4c0cd53ad7c4cc49e67471aed41d61f185;

  /// @notice Expiry of the root certificate, as a Unix timestamp.
  uint64 public constant ROOT_CA_CERT_NOT_AFTER = 2_519_044_085;

  /// @notice Path length constraint of the root certificate. -1 means unconstrained.
  int64 public constant ROOT_CA_CERT_MAX_PATH_LEN = -1;

  /// @notice `keccak256` of the root certificate's subject, matched against the issuer of its children.
  bytes32 public constant ROOT_CA_CERT_SUBJECT_HASH =
    0x3c3e2e5f1dd14dee5db88341ba71521e939afdb7881aa24c9f1e1c007a2fa8b6;

  /// @notice The root certificate's P-384 public key, as the raw 96-byte X || Y.
  bytes public constant ROOT_CA_CERT_PUB_KEY =
    hex"fc0254eba608c1f36870e29ada90be46383292736e894bfff672d989444b5051e534a4b1f6dbe3c0bc581a32b7b176070ede12d69a3fea211b66e752cf7dd1dd095f6f1370f4170843d9dc100121e4cf63012809664487c9796284304dc53ff4";

  /// @notice `keccak256` of the DER encoding of OID 1.2.840.10045.4.3.3, ecdsa-with-SHA384.
  /// @dev The only signature algorithm accepted, since the whole Nitro chain uses it.
  bytes32 public constant CERT_ALGO_OID = 0x53ce037f0dfaa43ef13b095f04e68a6b5e3f1519a01a3203a1e6440ba915b87e;

  /// @notice `keccak256` of the DER encoding of OID 1.2.840.10045.2.1, ecPublicKey.
  bytes32 public constant EC_PUB_KEY_OID = 0xb60fee1fd85f867dd7c8d16884a49a20287ebe4c0fb49294e9825988aa8e42b4;

  /// @notice `keccak256` of the DER encoding of OID 1.3.132.0.34, the NIST P-384 curve.
  bytes32 public constant SECP_384_R1_OID = 0xbd74344bb507daeb9ed315bc535f24a236ccab72c5cd6945fb0efe5c037e2097;

  /// @notice `keccak256` of the DER encoding of OID 2.5.29.19, the basicConstraints extension.
  bytes32 public constant BASIC_CONSTRAINTS_OID = 0x6351d72a43cb42fb9a2531a28608c278c89629f8f025b5f5dc705f3fe45e950a;

  /// @notice `keccak256` of the DER encoding of OID 2.5.29.15, the keyUsage extension.
  bytes32 public constant KEY_USAGE_OID = 0x45529d8772b07ebd6d507a1680da791f4a2192882bf89d518801579f7a5167d2;

  /// @notice Verified certificates by `keccak256` of their DER bytes, each packed as a `VerifiedCert`.
  mapping(bytes32 => bytes) public verified;

  /// @notice Seeds the store with the AWS Nitro root certificate, the one certificate trusted without a parent.
  constructor() {
    _saveVerified(
      ROOT_CA_CERT_HASH,
      VerifiedCert({
        ca: true,
        notAfter: ROOT_CA_CERT_NOT_AFTER,
        maxPathLen: ROOT_CA_CERT_MAX_PATH_LEN,
        subjectHash: ROOT_CA_CERT_SUBJECT_HASH,
        pubKey: ROOT_CA_CERT_PUB_KEY
      })
    );
  }

  /// @notice Verify a CA certificate against an already verified parent and store the result.
  /// @param cert DER-encoded certificate.
  /// @param parentCertHash `keccak256` of its issuer.
  /// @return `keccak256` of `cert`.
  function verifyCACert(bytes memory cert, bytes32 parentCertHash) external returns (bytes32) {
    bytes32 certHash = keccak256(cert);
    _verifyCert(cert, certHash, true, _loadVerified(parentCertHash));
    return certHash;
  }

  /// @notice Verify an end-entity certificate against an already verified parent and store the result.
  /// @param cert DER-encoded certificate.
  /// @param parentCertHash `keccak256` of its issuer.
  /// @return The verified certificate.
  function verifyClientCert(bytes memory cert, bytes32 parentCertHash) external returns (VerifiedCert memory) {
    return _verifyCert(cert, keccak256(cert), false, _loadVerified(parentCertHash));
  }

  /// @notice Look up a verified certificate.
  /// @param certHash `keccak256` of the DER certificate.
  /// @return The stored record, with an empty `pubKey` if the certificate was never verified.
  function getVerified(bytes32 certHash) external view returns (VerifiedCert memory) {
    return _loadVerified(certHash);
  }

  /// @dev Verifies a certificate against its parent, or returns the stored record if it was verified before.
  ///      A certificate is accepted only if its parent is a valid, unexpired CA that may still issue at this
  ///      depth, its issuer matches the parent's subject, and its signature checks out under the parent's key.
  function _verifyCert(bytes memory certificate, bytes32 certHash, bool ca, VerifiedCert memory parent)
    internal
    returns (VerifiedCert memory)
  {
    if (certHash != ROOT_CA_CERT_HASH) {
      require(parent.pubKey.length > 0, "parent cert unverified");
      require(parent.notAfter >= block.timestamp, "parent cert expired");
      require(parent.ca, "parent cert is not a CA");
      require(!ca || parent.maxPathLen != 0, "maxPathLen exceeded");
    }

    VerifiedCert memory cert = _loadVerified(certHash);
    if (cert.pubKey.length != 0) {
      require(cert.notAfter >= block.timestamp, "cert expired");
      require(cert.ca == ca, "cert is not a CA");
      return cert;
    }

    Asn1Ptr root = certificate.root();
    Asn1Ptr tbsCertPtr = certificate.firstChildOf(root);
    (uint64 notAfter, int64 maxPathLen, bytes32 issuerHash, bytes32 subjectHash, bytes memory pubKey) =
      _parseTbs(certificate, tbsCertPtr, ca);

    require(parent.subjectHash == issuerHash, "issuer / subject mismatch");

    // A certificate may not widen the issuing depth its parent allows.
    if (parent.maxPathLen > 0 && (maxPathLen < 0 || maxPathLen >= parent.maxPathLen)) {
      maxPathLen = parent.maxPathLen - 1;
    }

    _verifyCertSignature(certificate, tbsCertPtr, parent.pubKey);

    cert = VerifiedCert({ca: ca, notAfter: notAfter, maxPathLen: maxPathLen, subjectHash: subjectHash, pubKey: pubKey});
    _saveVerified(certHash, cert);

    emit CertVerified(certHash);

    return cert;
  }

  /// @dev Reads the head of the TBSCertificate: version and signature algorithm. Extensions are used throughout
  ///      the chain, so the version must be v3, encoded as 2 (RFC 5280 section 4.1.2.1).
  function _parseTbs(bytes memory certificate, Asn1Ptr ptr, bool ca)
    internal
    view
    returns (uint64 notAfter, int64 maxPathLen, bytes32 issuerHash, bytes32 subjectHash, bytes memory pubKey)
  {
    Asn1Ptr versionPtr = certificate.firstChildOf(ptr);
    Asn1Ptr vPtr = certificate.firstChildOf(versionPtr);
    Asn1Ptr serialPtr = certificate.nextSiblingOf(versionPtr);
    Asn1Ptr sigAlgoPtr = certificate.nextSiblingOf(serialPtr);

    require(certificate.keccak(sigAlgoPtr.content(), sigAlgoPtr.length()) == CERT_ALGO_OID, "invalid cert sig algo");
    uint256 version = certificate.uintAt(vPtr);
    require(version == 2, "version should be 3");

    (notAfter, maxPathLen, issuerHash, subjectHash, pubKey) = _parseTbsInner(certificate, sigAlgoPtr, ca);
  }

  /// @dev Walks the rest of the TBSCertificate, skipping the optional unique-ID fields (context tags 0x81 and
  ///      0x82) that may sit between the public key and the extensions.
  function _parseTbsInner(bytes memory certificate, Asn1Ptr sigAlgoPtr, bool ca)
    internal
    view
    returns (uint64 notAfter, int64 maxPathLen, bytes32 issuerHash, bytes32 subjectHash, bytes memory pubKey)
  {
    Asn1Ptr issuerPtr = certificate.nextSiblingOf(sigAlgoPtr);
    issuerHash = certificate.keccak(issuerPtr.content(), issuerPtr.length());
    Asn1Ptr validityPtr = certificate.nextSiblingOf(issuerPtr);
    Asn1Ptr subjectPtr = certificate.nextSiblingOf(validityPtr);
    subjectHash = certificate.keccak(subjectPtr.content(), subjectPtr.length());
    Asn1Ptr subjectPublicKeyInfoPtr = certificate.nextSiblingOf(subjectPtr);
    Asn1Ptr extensionsPtr = certificate.nextSiblingOf(subjectPublicKeyInfoPtr);

    if (certificate[extensionsPtr.header()] == 0x81) {
      // issuerUniqueID
      extensionsPtr = certificate.nextSiblingOf(extensionsPtr);
    }
    if (certificate[extensionsPtr.header()] == 0x82) {
      // subjectUniqueID
      extensionsPtr = certificate.nextSiblingOf(extensionsPtr);
    }

    notAfter = _verifyValidity(certificate, validityPtr);
    maxPathLen = _verifyExtensions(certificate, extensionsPtr, ca);
    pubKey = _parsePubKey(certificate, subjectPublicKeyInfoPtr);
  }

  /// @dev Reads the SubjectPublicKeyInfo, requiring an EC key on P-384, and returns the last 96 bytes of the key
  ///      bit string: the X and Y coordinates without the SEC1 uncompressed-point prefix.
  /// @return subjectPubKey The public key, as raw X || Y.
  function _parsePubKey(bytes memory certificate, Asn1Ptr subjectPublicKeyInfoPtr)
    internal
    pure
    returns (bytes memory subjectPubKey)
  {
    Asn1Ptr pubKeyAlgoPtr = certificate.firstChildOf(subjectPublicKeyInfoPtr);
    Asn1Ptr pubKeyAlgoIdPtr = certificate.firstChildOf(pubKeyAlgoPtr);
    Asn1Ptr algoParamsPtr = certificate.nextSiblingOf(pubKeyAlgoIdPtr);
    Asn1Ptr subjectPublicKeyPtr = certificate.nextSiblingOf(pubKeyAlgoPtr);
    Asn1Ptr subjectPubKeyPtr = certificate.bitstring(subjectPublicKeyPtr);

    require(
      certificate.keccak(pubKeyAlgoIdPtr.content(), pubKeyAlgoIdPtr.length()) == EC_PUB_KEY_OID, "invalid cert algo id"
    );
    require(
      certificate.keccak(algoParamsPtr.content(), algoParamsPtr.length()) == SECP_384_R1_OID, "invalid cert algo param"
    );

    uint256 end = subjectPubKeyPtr.content() + subjectPubKeyPtr.length();
    subjectPubKey = certificate.slice(end - 96, 96);
  }

  /// @dev Requires the current time to be inside the certificate's validity window.
  function _verifyValidity(bytes memory certificate, Asn1Ptr validityPtr) internal view returns (uint64 notAfter) {
    Asn1Ptr notBeforePtr = certificate.firstChildOf(validityPtr);
    Asn1Ptr notAfterPtr = certificate.nextSiblingOf(notBeforePtr);

    uint256 notBefore = certificate.timestampAt(notBeforePtr);
    notAfter = uint64(certificate.timestampAt(notAfterPtr));

    require(notBefore <= block.timestamp, "certificate not valid yet");
    require(notAfter >= block.timestamp, "certificate not valid anymore");
  }

  /// @dev Walks the extensions, which must include both basicConstraints and keyUsage. Extensions carry an
  ///      optional criticality boolean before their value, and the value is itself DER wrapped in an OCTET STRING.
  ///      An end-entity certificate may not carry a path length constraint at all.
  function _verifyExtensions(bytes memory certificate, Asn1Ptr extensionsPtr, bool ca)
    internal
    pure
    returns (int64 maxPathLen)
  {
    require(certificate[extensionsPtr.header()] == 0xa3, "invalid extensions");
    extensionsPtr = certificate.firstChildOf(extensionsPtr);
    Asn1Ptr extensionPtr = certificate.firstChildOf(extensionsPtr);
    uint256 end = extensionsPtr.content() + extensionsPtr.length();
    bool basicConstraintsFound = false;
    bool keyUsageFound = false;
    maxPathLen = -1;

    while (true) {
      Asn1Ptr oidPtr = certificate.firstChildOf(extensionPtr);
      bytes32 oid = certificate.keccak(oidPtr.content(), oidPtr.length());

      if (oid == BASIC_CONSTRAINTS_OID || oid == KEY_USAGE_OID) {
        Asn1Ptr valuePtr = certificate.nextSiblingOf(oidPtr);

        if (certificate[valuePtr.header()] == 0x01) {
          require(valuePtr.length() == 1, "invalid critical bool value");
          valuePtr = certificate.nextSiblingOf(valuePtr);
        }

        valuePtr = certificate.octetString(valuePtr);

        if (oid == BASIC_CONSTRAINTS_OID) {
          basicConstraintsFound = true;
          maxPathLen = _verifyBasicConstraintsExtension(certificate, valuePtr, ca);
        } else {
          keyUsageFound = true;
          _verifyKeyUsageExtension(certificate, valuePtr, ca);
        }
      }

      if (extensionPtr.content() + extensionPtr.length() == end) {
        break;
      }
      extensionPtr = certificate.nextSiblingOf(extensionPtr);
    }

    require(basicConstraintsFound, "basicConstraints not found");
    require(keyUsageFound, "keyUsage not found");
    require(ca || maxPathLen == -1, "maxPathLen must be undefined for client cert");
  }

  /// @dev Requires the extension's cA flag to match what the caller expects, and reads the path length
  ///      constraint. Both fields are optional and default to false and absent.
  function _verifyBasicConstraintsExtension(bytes memory certificate, Asn1Ptr valuePtr, bool ca)
    internal
    pure
    returns (int64 maxPathLen)
  {
    maxPathLen = -1;
    Asn1Ptr basicConstraintsPtr = certificate.firstChildOf(valuePtr);
    bool isCA;
    if (certificate[basicConstraintsPtr.header()] == 0x01) {
      require(basicConstraintsPtr.length() == 1, "invalid isCA bool value");
      isCA = certificate[basicConstraintsPtr.content()] == 0xff;
      basicConstraintsPtr = certificate.nextSiblingOf(basicConstraintsPtr);
    }
    require(ca == isCA, "isCA must be true for CA certs");
    if (certificate[basicConstraintsPtr.header()] == 0x02) {
      maxPathLen = int64(uint64(certificate.uintAt(basicConstraintsPtr)));
    }
  }

  /// @dev Requires keyCertSign on a CA and digitalSignature on an end-entity certificate.
  ///      The extension is a BIT STRING read most significant bit first, so digitalSignature (bit 0) is 0x80 and
  ///      keyCertSign (bit 5) is 0x04.
  function _verifyKeyUsageExtension(bytes memory certificate, Asn1Ptr valuePtr, bool ca) internal pure {
    uint256 value = certificate.bitstringUintAt(valuePtr);
    if (ca) {
      require(value & 0x04 == 0x04, "CertSign must be present");
    } else {
      require(value & 0x80 == 0x80, "DigitalSignature must be present");
    }
  }

  /// @dev Checks the certificate's signature: SHA-384 over the TBSCertificate, verified against the parent's key.
  ///      The signature is a DER SEQUENCE of two INTEGERs, repacked as `r` then `s`, each a 48-byte field element.
  function _verifyCertSignature(bytes memory certificate, Asn1Ptr ptr, bytes memory pubKey) internal view {
    Asn1Ptr sigAlgoPtr = certificate.nextSiblingOf(ptr);
    require(certificate.keccak(sigAlgoPtr.content(), sigAlgoPtr.length()) == CERT_ALGO_OID, "invalid cert sig algo");

    bytes memory hash = Sha2Ext.sha384(certificate, ptr.header(), ptr.totalLength());

    Asn1Ptr sigPtr = certificate.nextSiblingOf(sigAlgoPtr);
    Asn1Ptr sigBPtr = certificate.bitstring(sigPtr);
    Asn1Ptr sigRoot = certificate.rootOf(sigBPtr);
    Asn1Ptr sigRPtr = certificate.firstChildOf(sigRoot);
    Asn1Ptr sigSPtr = certificate.nextSiblingOf(sigRPtr);
    (uint128 rhi, uint256 rlo) = certificate.uint384At(sigRPtr);
    (uint128 shi, uint256 slo) = certificate.uint384At(sigSPtr);
    bytes memory sigPacked = abi.encodePacked(rhi, rlo, shi, slo);

    _verifySignature(pubKey, hash, sigPacked);
  }

  /// @dev P-384 verify. This is the Jacobian implementation, not the affine one upstream calls.
  /// @param pubKey Signer's public key, as raw X || Y.
  /// @param hash SHA-384 digest that was signed.
  /// @param sig Signature as `r || s`, each a 48-byte field element.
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

  /// @dev Packs a record into one `bytes` value: `ca (1) || notAfter (8) || maxPathLen (8) || subjectHash (32)`,
  ///      then the public key.
  function _saveVerified(bytes32 certHash, VerifiedCert memory cert) internal {
    verified[certHash] = abi.encodePacked(cert.ca, cert.notAfter, cert.maxPathLen, cert.subjectHash, cert.pubKey);
  }

  /// @dev Unpacks what `_saveVerified` wrote. An unknown hash yields a zeroed record with an empty public key.
  function _loadVerified(bytes32 certHash) internal view returns (VerifiedCert memory) {
    bytes memory packed = verified[certHash];
    if (packed.length == 0) {
      return VerifiedCert({ca: false, notAfter: 0, maxPathLen: 0, subjectHash: 0, pubKey: ""});
    }
    uint8 ca;
    uint64 notAfter;
    int64 maxPathLen;
    bytes32 subjectHash;
    assembly {
      ca := mload(add(packed, 0x1))
      notAfter := mload(add(packed, 0x9))
      maxPathLen := mload(add(packed, 0x11))
      subjectHash := mload(add(packed, 0x31))
    }
    bytes memory pubKey = packed.slice(0x31, packed.length - 0x31);
    return
      VerifiedCert({ca: ca != 0, notAfter: notAfter, maxPathLen: maxPathLen, subjectHash: subjectHash, pubKey: pubKey});
  }
}
