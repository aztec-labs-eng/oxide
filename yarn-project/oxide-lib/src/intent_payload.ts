import type { AztecAddress } from '@aztec/aztec.js/addresses';
import type { ContractFunctionInteraction } from '@aztec/aztec.js/contracts';
import { Fr } from '@aztec/aztec.js/fields';
import type { EthAddress } from '@aztec/foundation/eth-address';

import { BYTES_PER_FIELD, packBytesToFields, unpackFieldsToBytes } from './field_bytes.js';
import {
  SIPA_INTENT_BROADCAST_METADATA_FIELDS,
  SIPA_INTENT_PAYLOAD_FIELDS_LARGE,
  SIPA_INTENT_PAYLOAD_FIELDS_SMALL,
  SIPA_INTENT_PAYLOAD_FIELDS_XLARGE,
} from './oxide_constants.gen.js';

/**
 * The `SIPABroadcaster.broadcast_sipa_*` intent-payload transport. Every SIPA commits to `intentHash = keccak256(intentData)`;
 * the data plus any `proofs` are far larger than a private broadcast log can hold, so — like an L1 operation broadcast —
 * the abi-encoded `(intentData, proofs)` frame (see `encodeIntentPayload` in `@oxide/l1-contracts`) rides the enqueued
 * public call's arguments, which the node holds only until the tx finalizes, signalled by a `SIPABroadcast` public log.
 *
 * The enqueued `sipa_broadcast_event()` calldata is `[selector, ...metadata (6), ...payload (the tier's field count)]`.
 * The metadata is what the relayer predicts the SIPA address from plus the payload byte length:
 * `[implementation, recovery_address, deposit_pool, deposit_fee_store, resweepable, payload_bytes_len]`. This module owns
 * only the generic bytes<->fields packing; it never inspects the intent.
 */

/**
 * The `SIPABroadcaster.broadcast_sipa_*` payload size tiers, smallest first. Each tier's `intent_payload` array
 * holds a fixed field count, so its byte capacity is `fields * 31`: a deposit fits the small tier, registration
 * the large one, and the xlarge tier is headroom for a codec that outgrows both. Every tier enqueues the same
 * `sipa_broadcast_event()`, so a decoder that misses a tier drops its broadcasts silently — keep this list and
 * the Noir entrypoints in step.
 */
export const SIPA_INTENT_BROADCAST_TIERS = [
  { method: 'broadcast_sipa_small', fields: SIPA_INTENT_PAYLOAD_FIELDS_SMALL },
  { method: 'broadcast_sipa_large', fields: SIPA_INTENT_PAYLOAD_FIELDS_LARGE },
  { method: 'broadcast_sipa_xlarge', fields: SIPA_INTENT_PAYLOAD_FIELDS_XLARGE },
] as const;
export type SipaIntentBroadcastTier = (typeof SIPA_INTENT_BROADCAST_TIERS)[number];

/** The slice of the SIPABroadcaster bindings that broadcasting a SIPA intent uses. */
export interface SipaIntentBroadcaster {
  methods: {
    [M in SipaIntentBroadcastTier['method']]: (
      recipient: AztecAddress,
      sharedSecretSalt: Fr,
      intentHashHi: bigint,
      intentHashLo: bigint,
      implementation: EthAddress,
      recoveryAddress: EthAddress,
      depositPool: EthAddress,
      depositFeeStore: EthAddress,
      resweepable: boolean,
      bytesLen: number,
      fields: Fr[],
    ) => ContractFunctionInteraction;
  };
}

/** The dispatched function selector plus the broadcast metadata, preceding the payload fields. */
export const SIPA_INTENT_BROADCAST_EVENT_PREFIX_FIELDS = 1 + SIPA_INTENT_BROADCAST_METADATA_FIELDS;

/** The abi-encoded payload capacity in bytes — the largest tier's; the client throws before broadcasting past it. */
export const MAX_SIPA_INTENT_PAYLOAD_BYTES = SIPA_INTENT_BROADCAST_TIERS.at(-1)!.fields * BYTES_PER_FIELD;

/**
 * Pack the abi-encoded `(intentData, proofs)` payload into the fixed-size field array a broadcast argument needs,
 * zero-padded to the smallest tier that fits. The exact byte length travels as a separate argument, and `tier`
 * names the broadcast method to call.
 */
export function packIntentPayload(payload: Buffer): {
  tier: SipaIntentBroadcastTier;
  bytesLen: number;
  fields: Fr[];
} {
  if (payload.length > MAX_SIPA_INTENT_PAYLOAD_BYTES) {
    throw new Error(`SIPA intent payload is ${payload.length} bytes (max ${MAX_SIPA_INTENT_PAYLOAD_BYTES}).`);
  }
  const tier = SIPA_INTENT_BROADCAST_TIERS.find(t => payload.length <= t.fields * BYTES_PER_FIELD)!;
  return { tier, bytesLen: payload.length, fields: packBytesToFields(payload, tier.fields) };
}

/** Inverse of {@link packIntentPayload}. `fields` may include the zero padding or omit it. */
export function unpackIntentPayload(bytesLen: number, fields: Fr[]): Buffer {
  if (bytesLen > MAX_SIPA_INTENT_PAYLOAD_BYTES) {
    throw new Error(`SIPA intent payload length ${bytesLen} exceeds max ${MAX_SIPA_INTENT_PAYLOAD_BYTES}.`);
  }
  return unpackFieldsToBytes(bytesLen, fields);
}
