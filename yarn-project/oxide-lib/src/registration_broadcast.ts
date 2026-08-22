import { Fr } from '@aztec/aztec.js/fields';

import { BYTES_PER_FIELD, packBytesToFields, unpackFieldsToBytes } from './field_bytes.js';
import { REGISTRATION_BROADCAST_METADATA_FIELDS, REGISTRATION_SWEEP_PAYLOAD_FIELDS } from './oxide_constants.gen.js';

/**
 * The `SIPABroadcaster.broadcast_registration_sipa` transport: a registration SIPA carries far more than the
 * 15-field private broadcast log can hold (the registration sweep arguments are ~992 bytes), so — like an L1
 * operation broadcast — the payload rides the enqueued public call's arguments, which the node holds only until
 * the tx finalizes, and a `RegistrationSIPA` public log signals it.
 *
 * The enqueued `registration_sipa_event()` calldata is
 * `[selector, ...metadata (6), ...payload (REGISTRATION_SWEEP_PAYLOAD_FIELDS)]`. The metadata is the five plain
 * SIPA fields the relayer predicts the address from plus the payload byte length:
 * `[recipient_commitment, recovery_address, deposit_pool, deposit_fee_store, resweepable, payload_bytes_len]`.
 * The payload is the abi-encoded registration sweep arguments (see `encodeRegistrationSweepPayload` in
 * `@oxide/l1-contracts`) packed into 31-byte field chunks.
 */

/** The dispatched function selector plus the broadcast metadata, preceding the payload fields. */
export const REGISTRATION_BROADCAST_EVENT_PREFIX_FIELDS = 1 + REGISTRATION_BROADCAST_METADATA_FIELDS;

/** The public call carries the selector, the metadata, and the fixed-size payload array. */
export const REGISTRATION_BROADCAST_EVENT_CALLDATA_FIELDS =
  REGISTRATION_BROADCAST_EVENT_PREFIX_FIELDS + REGISTRATION_SWEEP_PAYLOAD_FIELDS;

/** The abi-encoded payload capacity in bytes; the client throws before broadcasting past it. */
export const MAX_REGISTRATION_SWEEP_PAYLOAD_BYTES = REGISTRATION_SWEEP_PAYLOAD_FIELDS * BYTES_PER_FIELD;

/** Pack the abi-encoded registration sweep payload into the fixed-size field array the broadcast argument needs. */
export function packRegistrationPayload(payload: Buffer): { bytesLen: number; fields: Fr[] } {
  if (payload.length > MAX_REGISTRATION_SWEEP_PAYLOAD_BYTES) {
    throw new Error(
      `Registration sweep payload is ${payload.length} bytes (max ${MAX_REGISTRATION_SWEEP_PAYLOAD_BYTES}).`,
    );
  }
  return { bytesLen: payload.length, fields: packBytesToFields(payload, REGISTRATION_SWEEP_PAYLOAD_FIELDS) };
}

/** Inverse of {@link packRegistrationPayload}. `fields` may include the zero padding or omit it. */
export function unpackRegistrationPayload(bytesLen: number, fields: Fr[]): Buffer {
  if (bytesLen > MAX_REGISTRATION_SWEEP_PAYLOAD_BYTES) {
    throw new Error(
      `Registration sweep payload length ${bytesLen} exceeds max ${MAX_REGISTRATION_SWEEP_PAYLOAD_BYTES}.`,
    );
  }
  return unpackFieldsToBytes(bytesLen, fields);
}
