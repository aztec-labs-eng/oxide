import { Fr } from '@aztec/aztec.js/fields';

import { BYTES_PER_FIELD, packBytesToFields, unpackFieldsToBytes } from './field_bytes.js';
import { SIPA_INTENT_BROADCAST_METADATA_FIELDS, SIPA_INTENT_PAYLOAD_FIELDS } from './oxide_constants.gen.js';

export const SIPA_INTENT_BROADCAST_EVENT_PREFIX_FIELDS = 1 + SIPA_INTENT_BROADCAST_METADATA_FIELDS;

export const SIPA_INTENT_BROADCAST_EVENT_CALLDATA_FIELDS =
  SIPA_INTENT_BROADCAST_EVENT_PREFIX_FIELDS + SIPA_INTENT_PAYLOAD_FIELDS;

export const MAX_SIPA_INTENT_PAYLOAD_BYTES = SIPA_INTENT_PAYLOAD_FIELDS * BYTES_PER_FIELD;

export function packIntentPayload(payload: Buffer): { bytesLen: number; fields: Fr[] } {
  if (payload.length > MAX_SIPA_INTENT_PAYLOAD_BYTES) {
    throw new Error(`SIPA intent payload is ${payload.length} bytes (max ${MAX_SIPA_INTENT_PAYLOAD_BYTES}).`);
  }
  return { bytesLen: payload.length, fields: packBytesToFields(payload, SIPA_INTENT_PAYLOAD_FIELDS) };
}

export function unpackIntentPayload(bytesLen: number, fields: Fr[]): Buffer {
  if (bytesLen > MAX_SIPA_INTENT_PAYLOAD_BYTES) {
    throw new Error(`SIPA intent payload length ${bytesLen} exceeds max ${MAX_SIPA_INTENT_PAYLOAD_BYTES}.`);
  }
  return unpackFieldsToBytes(bytesLen, fields);
}
