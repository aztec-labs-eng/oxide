import { Fr } from '@aztec/aztec.js/fields';

import { BYTES_PER_FIELD, packBytesToFields, unpackFieldsToBytes } from './field_bytes.js';
import { SIPA_INTENT_BROADCAST_METADATA_FIELDS, SIPA_INTENT_PAYLOAD_FIELDS } from './oxide_constants.gen.js';

/**
 * The `SIPABroadcaster.broadcast_sipa` intent-payload transport. Every SIPA commits to `intentHash = keccak256(intentData)`;
 * the data plus any `proofs` are far larger than a private broadcast log can hold, so — like an L1 operation broadcast —
 * the abi-encoded `(intentData, proofs)` frame (see `encodeIntentPayload` in `@oxide/l1-contracts`) rides the enqueued
 * public call's arguments, which the node holds only until the tx finalizes, signalled by a `SIPABroadcast` public log.
 *
 * The enqueued `sipa_broadcast_event()` calldata is `[selector, ...metadata (6), ...payload (SIPA_INTENT_PAYLOAD_FIELDS)]`.
 * The metadata is what the relayer predicts the SIPA address from plus the payload byte length:
 * `[implementation, recovery_address, deposit_pool, deposit_fee_store, resweepable, payload_bytes_len]`. This module owns
 * only the generic bytes<->fields packing; it never inspects the intent.
 */

/** The dispatched function selector plus the broadcast metadata, preceding the payload fields. */
export const SIPA_INTENT_BROADCAST_EVENT_PREFIX_FIELDS = 1 + SIPA_INTENT_BROADCAST_METADATA_FIELDS;

/** The public call carries the selector, the metadata, and the fixed-size payload array. */
export const SIPA_INTENT_BROADCAST_EVENT_CALLDATA_FIELDS =
  SIPA_INTENT_BROADCAST_EVENT_PREFIX_FIELDS + SIPA_INTENT_PAYLOAD_FIELDS;

/** The abi-encoded payload capacity in bytes; the client throws before broadcasting past it. */
export const MAX_SIPA_INTENT_PAYLOAD_BYTES = SIPA_INTENT_PAYLOAD_FIELDS * BYTES_PER_FIELD;

/** Pack the abi-encoded `(intentData, proofs)` payload into the fixed-size field array the broadcast argument needs. */
export function packIntentPayload(payload: Buffer): { bytesLen: number; fields: Fr[] } {
  if (payload.length > MAX_SIPA_INTENT_PAYLOAD_BYTES) {
    throw new Error(`SIPA intent payload is ${payload.length} bytes (max ${MAX_SIPA_INTENT_PAYLOAD_BYTES}).`);
  }
  return { bytesLen: payload.length, fields: packBytesToFields(payload, SIPA_INTENT_PAYLOAD_FIELDS) };
}

/** Inverse of {@link packIntentPayload}. `fields` may include the zero padding or omit it. */
export function unpackIntentPayload(bytesLen: number, fields: Fr[]): Buffer {
  if (bytesLen > MAX_SIPA_INTENT_PAYLOAD_BYTES) {
    throw new Error(`SIPA intent payload length ${bytesLen} exceeds max ${MAX_SIPA_INTENT_PAYLOAD_BYTES}.`);
  }
  return unpackFieldsToBytes(bytesLen, fields);
}
