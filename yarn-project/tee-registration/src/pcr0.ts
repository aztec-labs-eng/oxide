import { parseCoseSign1, parseNitroPayload } from './nitro_attestation/parsers.js';

/**
 * Extracts the 48-byte PCR0 measurement from a raw AWS Nitro COSE_Sign1 attestation document.
 * Convenience wrapper over `parseCoseSign1` + `parseNitroPayload` for callers that only need
 * the enclave image hash (e.g. operator scripts populating the on-chain approved-PCR0 list).
 */
export function getPcr0(attestation: Buffer): Buffer {
  const { payloadBytes } = parseCoseSign1(attestation);
  return parseNitroPayload(payloadBytes).pcr0;
}
