import { Buffer32 } from '@aztec/foundation/buffer';
import { keccak256 } from '@aztec/foundation/crypto/keccak';

import { parseCoseSign1, parseNitroPayload } from './nitro_attestation/parsers.js';

/** Extracts the 48-byte PCR0 enclave image measurement from a raw AWS Nitro COSE_Sign1 attestation document. */
export function getPcr0(attestation: Buffer): Buffer {
  const { payloadBytes } = parseCoseSign1(attestation);
  return parseNitroPayload(payloadBytes).pcr0;
}

/** The form the portal keys its approved-PCR0 allow-list by. */
export function hashPcr0(pcr0: Buffer): Buffer32 {
  return Buffer32.fromString(keccak256(pcr0).toString('hex'));
}

export function getPcr0Hash(attestation: Buffer): Buffer32 {
  return hashPcr0(getPcr0(attestation));
}
