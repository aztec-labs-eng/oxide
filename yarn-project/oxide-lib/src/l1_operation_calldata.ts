import { Fr } from '@aztec/aztec.js/fields';

import { BYTES_PER_FIELD, packBytesToFields, unpackFieldsToBytes } from './field_bytes.js';
import {
  L1_OPERATION_CALLDATA_FIELDS_16K,
  L1_OPERATION_CALLDATA_FIELDS_32K,
  L1_OPERATION_CALLDATA_FIELDS_64K,
  L1_OPERATION_CALLDATA_FIELDS_128K,
  L1_OPERATION_METADATA_FIELDS,
} from './oxide_constants.gen.js';

/** Bytes packed per field; 31 keeps every chunk below the BN254 modulus. */
export const L1_OPERATION_CALLDATA_BYTES_PER_FIELD = BYTES_PER_FIELD;

/**
 * The `SIPABroadcaster.broadcast_l1_operation_*` size tiers, smallest first. Each tier's `l1_calldata`
 * array holds ceil(bytes / 31) fields, so its byte capacity is `fields * 31`.
 */
export const L1_OPERATION_BROADCAST_TIERS = [
  { method: 'broadcast_l1_operation_16k', fields: L1_OPERATION_CALLDATA_FIELDS_16K },
  { method: 'broadcast_l1_operation_32k', fields: L1_OPERATION_CALLDATA_FIELDS_32K },
  { method: 'broadcast_l1_operation_64k', fields: L1_OPERATION_CALLDATA_FIELDS_64K },
  { method: 'broadcast_l1_operation_128k', fields: L1_OPERATION_CALLDATA_FIELDS_128K },
] as const;
export type L1OperationBroadcastTier = (typeof L1_OPERATION_BROADCAST_TIERS)[number];

/** An Ethereum tx's maximum calldata; the 128k tier is sized to carry exactly this. */
export const MAX_L1_OPERATION_CALLDATA_BYTES = 128 * 1024;

/** The dispatched function selector plus the broadcast metadata, preceding `l1_calldata`. */
export const L1_OPERATION_EVENT_PREFIX_FIELDS = 1 + L1_OPERATION_METADATA_FIELDS;

/**
 * Pack L1 calldata into the broadcast layout — big-endian 31-byte chunks, zero-padded to the smallest
 * tier that fits. The exact byte length travels as a separate argument, and `tier` names the broadcast
 * method to call.
 */
export function encodeL1OperationCalldata(calldata: Buffer): {
  tier: L1OperationBroadcastTier;
  bytesLen: number;
  fields: Fr[];
} {
  if (calldata.length > MAX_L1_OPERATION_CALLDATA_BYTES) {
    throw new Error(`L1 operation calldata is ${calldata.length} bytes (max ${MAX_L1_OPERATION_CALLDATA_BYTES}).`);
  }
  const tier = L1_OPERATION_BROADCAST_TIERS.find(
    t => calldata.length <= t.fields * L1_OPERATION_CALLDATA_BYTES_PER_FIELD,
  )!;
  return { tier, bytesLen: calldata.length, fields: packBytesToFields(calldata, tier.fields) };
}

/** Inverse of {@link encodeL1OperationCalldata}. `fields` may include the zero padding or omit it. */
export function decodeL1OperationCalldata(bytesLen: number, fields: Fr[]): Buffer {
  if (bytesLen > MAX_L1_OPERATION_CALLDATA_BYTES) {
    throw new Error(`L1 operation calldata length ${bytesLen} exceeds max ${MAX_L1_OPERATION_CALLDATA_BYTES}.`);
  }
  return unpackFieldsToBytes(bytesLen, fields);
}
