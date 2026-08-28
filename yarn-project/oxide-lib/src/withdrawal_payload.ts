import { Fr } from '@aztec/aztec.js/fields';

import { getUserPayloadHash } from './content_hash.js';
import {
  WITHDRAWAL_PAYLOAD_FIELDS_1K,
  WITHDRAWAL_PAYLOAD_FIELDS_16K,
  WITHDRAWAL_PAYLOAD_METADATA_FIELDS,
  WITHDRAWAL_PAYLOAD_TYPE_RAW_USER,
} from './oxide_constants.gen.js';

/** Bytes packed into each field. The zero high byte keeps the field below the BN254 modulus. */
export const WITHDRAWAL_PAYLOAD_BYTES_PER_FIELD = 31;

/** The payload is the committed user payload for a future withdrawal executor. */
export const RAW_USER_PAYLOAD = WITHDRAWAL_PAYLOAD_TYPE_RAW_USER;

/** The event selector plus the withdrawal-payload metadata fields. */
export const WITHDRAWAL_PAYLOAD_EVENT_PREFIX_FIELDS = 1 + WITHDRAWAL_PAYLOAD_METADATA_FIELDS;

/** Fixed SIPABroadcaster payload tiers, ordered from smallest to largest. */
export const WITHDRAWAL_PAYLOAD_BROADCAST_TIERS = [
  { method: 'broadcast_withdrawal_payload_1k', fields: WITHDRAWAL_PAYLOAD_FIELDS_1K, maxBytes: 1024 },
  { method: 'broadcast_withdrawal_payload_16k', fields: WITHDRAWAL_PAYLOAD_FIELDS_16K, maxBytes: 16 * 1024 },
] as const;
export type WithdrawalPayloadBroadcastTier = (typeof WITHDRAWAL_PAYLOAD_BROADCAST_TIERS)[number];

/** The largest fixed-size payload that the broadcaster accepts. */
export const MAX_WITHDRAWAL_PAYLOAD_BYTES = 16 * 1024;

export interface EncodedWithdrawalPayload {
  tier: WithdrawalPayloadBroadcastTier;
  payloadType: number;
  bytesLen: number;
  fields: Fr[];
  userPayloadHash: Fr;
}

export interface DecodedWithdrawalPayload {
  tier: WithdrawalPayloadBroadcastTier;
  payloadType: number;
  payload: Buffer;
  userPayloadHash: Fr;
}

/** Pack a typed withdrawal payload into a fixed broadcast tier. */
export function encodeWithdrawalPayload(payload: Buffer, payloadType = RAW_USER_PAYLOAD): EncodedWithdrawalPayload {
  assertPayloadType(payloadType);
  const tier = WITHDRAWAL_PAYLOAD_BROADCAST_TIERS.find(candidate => payload.length <= candidate.maxBytes);
  if (!tier) {
    throw new Error(`Withdrawal payload is ${payload.length} bytes (max ${MAX_WITHDRAWAL_PAYLOAD_BYTES}).`);
  }

  const fields: Fr[] = [];
  for (let offset = 0; offset < payload.length; offset += WITHDRAWAL_PAYLOAD_BYTES_PER_FIELD) {
    const chunk = Buffer.alloc(32);
    payload.copy(chunk, 1, offset, Math.min(offset + WITHDRAWAL_PAYLOAD_BYTES_PER_FIELD, payload.length));
    fields.push(Fr.fromBuffer(chunk));
  }
  while (fields.length < tier.fields) {
    fields.push(Fr.ZERO);
  }

  return { tier, payloadType, bytesLen: payload.length, fields, userPayloadHash: getUserPayloadHash(payload) };
}

/**
 * Decode a fixed-tier withdrawal payload. The decoder rejects non-canonical field bytes and non-zero padding.
 */
export function decodeWithdrawalPayload(payloadType: number, bytesLen: number, fields: Fr[]): DecodedWithdrawalPayload {
  assertPayloadType(payloadType);
  if (!Number.isSafeInteger(bytesLen) || bytesLen < 0) {
    throw new Error(`Withdrawal payload length must be a non-negative safe integer, got ${bytesLen}.`);
  }
  const tier = WITHDRAWAL_PAYLOAD_BROADCAST_TIERS.find(candidate => candidate.fields === fields.length);
  if (!tier) {
    throw new Error(`Withdrawal payload has ${fields.length} fields. Expected a fixed 1 KiB or 16 KiB tier.`);
  }
  if (bytesLen > tier.maxBytes) {
    throw new Error(`Withdrawal payload length ${bytesLen} exceeds the ${tier.maxBytes}-byte tier limit.`);
  }

  const packed = Buffer.alloc(tier.fields * WITHDRAWAL_PAYLOAD_BYTES_PER_FIELD);
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i].toBuffer();
    if (field[0] !== 0) {
      throw new Error(`Withdrawal payload field ${i} uses a non-zero high byte.`);
    }
    field.copy(packed, i * WITHDRAWAL_PAYLOAD_BYTES_PER_FIELD, 1);
  }
  for (let i = bytesLen; i < packed.length; i++) {
    if (packed[i] !== 0) {
      throw new Error(`Withdrawal payload has non-zero padding at byte ${i}.`);
    }
  }

  const payload = packed.subarray(0, bytesLen);
  return { tier, payloadType, payload, userPayloadHash: getUserPayloadHash(payload) };
}

/** Hash the payload bytes that a future withdrawal message commits to. */
export function getWithdrawalPayloadHash(payload: Buffer): Fr {
  return getUserPayloadHash(payload);
}

function assertPayloadType(payloadType: number): void {
  if (!Number.isSafeInteger(payloadType) || payloadType < 0 || payloadType > 0xff) {
    throw new Error(`Withdrawal payload type must fit in u8, got ${payloadType}.`);
  }
}
