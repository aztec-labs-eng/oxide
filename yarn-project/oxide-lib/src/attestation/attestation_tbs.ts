import { Buffer32 } from '@aztec/foundation/buffer';
import { keccak256 } from '@aztec/foundation/crypto/keccak';

import { cborArray, cborBytes, cborText, parseCoseSign1 } from './nitro_attestation/parsers.js';

export interface DecodedAttestationTbs {
  /** RFC 9052 §4.4 Sig_structure bytes: what the COSE signature is verified over. */
  attestationTbs: Buffer;
  /** Key the on-chain validator stages verification results under. */
  attestationTbsKeccak: Buffer32;
  /** COSE-Sign1 signature over `attestationTbs` (ECDSA-P384 r||s, 96 bytes). */
  signature: Buffer;
}

/**
 * Pure-TS port of `NitroValidator.decodeAttestationTbs`, so callers can prepare every TEE registration input without
 * a round trip to L1. Matches the on-chain construction byte-for-byte under canonical CBOR encoding.
 */
export function decodeAttestationTbs(attestation: Buffer): DecodedAttestationTbs {
  const { protectedHeaders, payloadBytes, signature } = parseCoseSign1(attestation);
  const attestationTbs = cborArray([
    cborText('Signature1'),
    cborBytes(protectedHeaders),
    cborBytes(Buffer.alloc(0)),
    cborBytes(payloadBytes),
  ]);
  const attestationTbsKeccak = Buffer32.fromBuffer(keccak256(attestationTbs));
  return { attestationTbs, attestationTbsKeccak, signature };
}
