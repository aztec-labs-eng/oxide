import type { ContractFunctionInteraction } from '@aztec/aztec.js/contracts';
import { Fr } from '@aztec/aztec.js/fields';
import type { EthAddress } from '@aztec/foundation/eth-address';

import {
  L1_OPERATION_CALLDATA_FIELDS_16K,
  L1_OPERATION_CALLDATA_FIELDS_32K,
  L1_OPERATION_CALLDATA_FIELDS_64K,
  L1_OPERATION_CALLDATA_FIELDS_128K,
  L1_OPERATION_METADATA_FIELDS,
} from './oxide_constants.gen.js';

/** Bytes packed per field; 31 keeps every chunk below the BN254 modulus. */
export const L1_OPERATION_CALLDATA_BYTES_PER_FIELD = 31;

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

/**
 * The slice of the SIPABroadcaster bindings that broadcasting an L1 operation uses: one method per size
 * tier above. Structural, so clients that do not load the generated `@oxide/noir-contracts.js` bindings
 * can supply their own. The generated contract satisfies this type — asserted at compile time in
 * oxide-client's `broadcaster.ts`.
 */
export interface L1OperationBroadcaster {
  methods: {
    [M in L1OperationBroadcastTier['method']]: (
      target: EthAddress,
      payoutToken: EthAddress,
      bytesLen: number,
      fields: Fr[],
    ) => ContractFunctionInteraction;
  };
}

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
  const fields: Fr[] = [];
  for (let offset = 0; offset < calldata.length; offset += L1_OPERATION_CALLDATA_BYTES_PER_FIELD) {
    const chunk = Buffer.alloc(32);
    calldata.copy(chunk, 1, offset, Math.min(offset + L1_OPERATION_CALLDATA_BYTES_PER_FIELD, calldata.length));
    fields.push(Fr.fromBuffer(chunk));
  }
  while (fields.length < tier.fields) {
    fields.push(Fr.ZERO);
  }
  return { tier, bytesLen: calldata.length, fields };
}

/** Inverse of {@link encodeL1OperationCalldata}. `fields` may include the zero padding or omit it. */
export function decodeL1OperationCalldata(bytesLen: number, fields: Fr[]): Buffer {
  if (bytesLen > MAX_L1_OPERATION_CALLDATA_BYTES) {
    throw new Error(`L1 operation calldata length ${bytesLen} exceeds max ${MAX_L1_OPERATION_CALLDATA_BYTES}.`);
  }
  const usedFields = Math.ceil(bytesLen / L1_OPERATION_CALLDATA_BYTES_PER_FIELD);
  if (fields.length < usedFields) {
    throw new Error(`L1 operation calldata of ${bytesLen} bytes needs ${usedFields} fields, got ${fields.length}.`);
  }
  const bytes = Buffer.alloc(usedFields * L1_OPERATION_CALLDATA_BYTES_PER_FIELD);
  for (let i = 0; i < usedFields; i++) {
    fields[i].toBuffer().copy(bytes, i * L1_OPERATION_CALLDATA_BYTES_PER_FIELD, 1);
  }
  return bytes.subarray(0, bytesLen);
}
