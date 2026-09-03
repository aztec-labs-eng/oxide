import { BYTES_PER_FIELD } from '@oxide/oxide-lib/field_bytes.js';
import {
  MAX_SIPA_INTENT_PAYLOAD_BYTES,
  SIPA_INTENT_BROADCAST_TIERS,
  packIntentPayload,
} from '@oxide/oxide-lib/intent_payload.js';

import { describe, expect, test } from '@jest/globals';
import type { Hex } from 'viem';

import type { UserRecordArg } from './account_metadata_registry.js';
import {
  type RegistrationIntent,
  type RegistrationProofs,
  decodeIntentPayload,
  decodeRegistrationIntentData,
  decodeRegistrationProofs,
  decodeRegistrationRecord,
  encodeDepositIntentData,
  encodeIntentPayload,
  encodeRegistrationIntentData,
  encodeRegistrationProofs,
  encodeRegistrationRecord,
} from './intent.js';
import { buildXmtpBindingUserOp } from './xmtp_binding.js';

const [SMALL_TIER, LARGE_TIER] = SIPA_INTENT_BROADCAST_TIERS;

const RECIPIENT_COMMITMENT = `0x${'ab'.repeat(32)}` as Hex;

const OWNER = '0x1111111111111111111111111111111111111111' as const;
const NAME_HASH = `0x${'11'.repeat(32)}` as Hex;
const RECORD: UserRecordArg = {
  l2Address: `0x${'22'.repeat(32)}`,
  rollupVersion: 4n,
  publicKey: { x: 123n, y: 456n },
  resolverOperator: '0x2222222222222222222222222222222222222222',
};

/** A binding envelope at its real width: version(1) ++ xmtp address(20) ++ secp256k1 signature(65). */
const XMTP_BINDING = `0x01${'22'.repeat(20)}${'33'.repeat(65)}` as Hex;

const INTENT: RegistrationIntent = {
  owner: OWNER,
  nameHash: NAME_HASH,
  record: RECORD,
  xmtpBinding: XMTP_BINDING,
  beneficiaryId: 7n,
  recipientCommitment: RECIPIENT_COMMITMENT,
};

const BINDING_USER_OP_SIG = `0x${'9a'.repeat(65)}` as Hex;

const PROOFS: RegistrationProofs = {
  consentSig: `0x${'cd'.repeat(65)}`,
  domainAuth: { nonce: 7n, deadline: 111n, signature: `0x${'ef'.repeat(65)}` },
  signedTerms: { fee: 0n, minDeposit: 0n, nonce: 0n, deadline: 0n, signature: '0x' },
  bindingUserOpSig: BINDING_USER_OP_SIG,
};

/** The worst-case registration proofs: the operator signed the terms and the owner signed a binding write, so every
 *  signature is present. */
const SIGNED_TERMS_PROOFS: RegistrationProofs = {
  ...PROOFS,
  signedTerms: { fee: 1n, minDeposit: 2n, nonce: 3n, deadline: 444n, signature: `0x${'ba'.repeat(65)}` },
};

/** The abi-encoded `(intentData, proofs)` frame for a registration, as `packIntentPayload` takes it. */
function registrationPayload(intent: RegistrationIntent, proofs: RegistrationProofs): Buffer {
  const payload = encodeIntentPayload(encodeRegistrationIntentData(intent), encodeRegistrationProofs(proofs));
  return Buffer.from(payload.slice(2), 'hex');
}

describe('intent codec', () => {
  test('deposit intent payload round-trips through the generic frame', () => {
    const intentData = encodeDepositIntentData(RECIPIENT_COMMITMENT);
    const payload = encodeIntentPayload(intentData, '0x');
    const decoded = decodeIntentPayload(payload);
    expect(decoded.intentData).toBe(intentData);
    expect(decoded.proofs).toBe('0x');
  });

  test('deposit intentData is the abi-encoded 32-byte commitment', () => {
    // abi.encode(bytes32) is the word itself, so DepositSIPA's `abi.decode(intentData, (bytes32))` recovers it.
    expect(encodeDepositIntentData(RECIPIENT_COMMITMENT)).toBe(RECIPIENT_COMMITMENT);
  });

  test('registration record round-trips, binding included', () => {
    const recordData = encodeRegistrationRecord(OWNER, NAME_HASH, RECORD, XMTP_BINDING);
    expect(decodeRegistrationRecord(recordData)).toEqual({
      owner: OWNER,
      nameHash: NAME_HASH,
      record: RECORD,
      xmtpBinding: XMTP_BINDING,
    });
  });

  test('a registration that installs no binding round-trips an empty one', () => {
    const recordData = encodeRegistrationRecord(OWNER, NAME_HASH, RECORD, '0x');
    expect(decodeRegistrationRecord(recordData).xmtpBinding).toBe('0x');
  });

  // The consent signature covers `recordData`, so the binding cannot be swapped after the owner signs — which is the
  // whole reason the VALUE lives here and not in the proofs.
  test('the binding changes the record bytes the consent signature covers', () => {
    expect(encodeRegistrationRecord(OWNER, NAME_HASH, RECORD, XMTP_BINDING)).not.toBe(
      encodeRegistrationRecord(OWNER, NAME_HASH, RECORD, '0x'),
    );
  });

  test('registration intent round-trips', () => {
    const intentData = encodeRegistrationIntentData(INTENT);
    expect(decodeRegistrationIntentData(intentData)).toEqual(INTENT);
  });

  test('registration proofs round-trip', () => {
    const proofs = encodeRegistrationProofs(PROOFS);
    expect(decodeRegistrationProofs(proofs)).toEqual(PROOFS);
  });

  test('registration proofs round-trip an absent binding write', () => {
    const proofs = encodeRegistrationProofs({ ...PROOFS, bindingUserOpSig: '0x' });
    expect(decodeRegistrationProofs(proofs).bindingUserOpSig).toBe('0x');
  });

  // The proofs carry the signature and nothing else about the operation, so a relayer has no gas field to starve and
  // no calldata to swap: the controller rebuilds all of it.
  test('the binding proof is the bare signature', () => {
    expect(decodeRegistrationProofs(encodeRegistrationProofs(PROOFS)).bindingUserOpSig).toBe(BINDING_USER_OP_SIG);
    const userOp = buildXmtpBindingUserOp({ account: OWNER, binding: XMTP_BINDING });
    expect(encodeRegistrationProofs(PROOFS)).not.toContain(userOp.accountGasLimits.slice(2));
  });

  test('registration intent payload round-trips through the generic frame', () => {
    const intentData = encodeRegistrationIntentData(INTENT);
    const proofs = encodeRegistrationProofs(PROOFS);
    const payload = encodeIntentPayload(intentData, proofs);
    const decoded = decodeIntentPayload(payload);
    expect(decodeRegistrationIntentData(decoded.intentData)).toEqual(INTENT);
    expect(decodeRegistrationProofs(decoded.proofs)).toEqual(PROOFS);
  });

  // The frame is intent-agnostic: it moves two opaque blobs. Growing a registration must never teach it a
  // registration-shaped branch, so the widest registration goes through the same two calls a deposit does.
  test('the generic frame stays intent-agnostic', () => {
    const payload = encodeIntentPayload(
      encodeRegistrationIntentData(INTENT),
      encodeRegistrationProofs(SIGNED_TERMS_PROOFS),
    );
    const decoded = decodeIntentPayload(payload);
    expect(decoded.intentData).toBe(encodeRegistrationIntentData(INTENT));
    expect(decoded.proofs).toBe(encodeRegistrationProofs(SIGNED_TERMS_PROOFS));
  });

  // Registration is the largest intent, and its worst case is operator-signed terms plus a binding write — those
  // signatures are present only then, and they are what push the payload closest to the cap. The broadcaster's
  // payload array is fixed-size, so a payload that outgrows it makes registration unbroadcastable rather than merely
  // expensive, and only this shape reveals it.
  test('the largest registration payload fits the broadcaster capacity', () => {
    const payload = registrationPayload(INTENT, SIGNED_TERMS_PROOFS);
    expect(payload.length).toBeLessThanOrEqual(MAX_SIPA_INTENT_PAYLOAD_BYTES);
    expect(() => packIntentPayload(payload)).not.toThrow();
  });

  test('a registration takes the large tier and a deposit still takes the small one', () => {
    // The large tier exists for exactly this payload; the small one must keep serving a bare deposit, or every
    // deposit pays for 80 fields it does not use.
    expect(packIntentPayload(registrationPayload(INTENT, SIGNED_TERMS_PROOFS)).tier).toBe(LARGE_TIER);
    const deposit = encodeIntentPayload(encodeDepositIntentData(RECIPIENT_COMMITMENT), '0x');
    expect(packIntentPayload(Buffer.from(deposit.slice(2), 'hex')).tier).toBe(SMALL_TIER);
  });

  // Pinned so a codec change that inflates the payload shows up here rather than as an unbroadcastable registration.
  test('the largest registration payload measures 1536 bytes, 50 of the large tier 80 fields', () => {
    const payload = registrationPayload(INTENT, SIGNED_TERMS_PROOFS);
    expect(payload.length).toBe(1536);
    expect(Math.ceil(payload.length / BYTES_PER_FIELD)).toBe(50);
    expect(LARGE_TIER.fields).toBe(80);
  });
});
