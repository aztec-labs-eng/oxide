import { MAX_SIPA_INTENT_PAYLOAD_BYTES, packIntentPayload } from '@oxide/oxide-lib/intent_payload.js';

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

const RECIPIENT_COMMITMENT = `0x${'ab'.repeat(32)}` as Hex;
const NAME_PORTAL_RECIPIENT = `0x${'ac'.repeat(32)}` as Hex;

const OWNER = '0x1111111111111111111111111111111111111111' as const;
const NAME_HASH = `0x${'11'.repeat(32)}` as Hex;
const RECORD: UserRecordArg = {
  l2Address: `0x${'22'.repeat(32)}`,
  rollupVersion: 4n,
  publicKey: { x: 123n, y: 456n },
  resolverOperator: '0x2222222222222222222222222222222222222222',
  xmtpPublicKey: { x: 789n, y: 1011n },
};

const INTENT: RegistrationIntent = {
  owner: OWNER,
  nameHash: NAME_HASH,
  record: RECORD,
  beneficiaryId: 7n,
  recipientCommitment: RECIPIENT_COMMITMENT,
  namePortalRecipient: NAME_PORTAL_RECIPIENT,
};

const PROOFS: RegistrationProofs = {
  consentSig: `0x${'cd'.repeat(65)}`,
  domainAuth: { nonce: 7n, deadline: 111n, signature: `0x${'ef'.repeat(65)}` },
  signedTerms: { fee: 0n, minDeposit: 0n, nonce: 0n, deadline: 0n, signature: '0x' },
};

/** The worst-case registration proofs: the operator signed the terms, so every signature is present. */
const SIGNED_TERMS_PROOFS: RegistrationProofs = {
  ...PROOFS,
  signedTerms: { fee: 1n, minDeposit: 2n, nonce: 3n, deadline: 444n, signature: `0x${'ba'.repeat(65)}` },
};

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

  test('registration record round-trips', () => {
    const recordData = encodeRegistrationRecord(OWNER, NAME_HASH, RECORD);
    expect(decodeRegistrationRecord(recordData)).toEqual({ owner: OWNER, nameHash: NAME_HASH, record: RECORD });
  });

  test('registration intent round-trips', () => {
    const intentData = encodeRegistrationIntentData(INTENT);
    expect(decodeRegistrationIntentData(intentData)).toEqual(INTENT);
  });

  test('registration proofs round-trip', () => {
    const proofs = encodeRegistrationProofs(PROOFS);
    expect(decodeRegistrationProofs(proofs)).toEqual(PROOFS);
  });

  test('registration intent payload round-trips through the generic frame', () => {
    const intentData = encodeRegistrationIntentData(INTENT);
    const proofs = encodeRegistrationProofs(PROOFS);
    const payload = encodeIntentPayload(intentData, proofs);
    const decoded = decodeIntentPayload(payload);
    expect(decodeRegistrationIntentData(decoded.intentData)).toEqual(INTENT);
    expect(decodeRegistrationProofs(decoded.proofs)).toEqual(PROOFS);
  });

  // Registration is the largest intent, and its worst case is operator-signed terms — the terms
  // signature is present only then, and it is what pushes the payload closest to the cap. The
  // broadcaster's payload array is fixed-size, so a payload that outgrows it makes registration
  // unbroadcastable rather than merely expensive, and only this shape reveals it: the terms-less
  // payload has ~96 bytes more slack and stays under a cap the signed one has already passed.
  test('the largest registration payload fits the broadcaster capacity', () => {
    const payload = encodeIntentPayload(
      encodeRegistrationIntentData(INTENT),
      encodeRegistrationProofs(SIGNED_TERMS_PROOFS),
    );
    // `encodeIntentPayload` returns hex; the cap is in bytes, which is what `packIntentPayload` checks.
    const payloadBytes = Buffer.from(payload.slice(2), 'hex');
    expect(payloadBytes.length).toBeLessThanOrEqual(MAX_SIPA_INTENT_PAYLOAD_BYTES);
    expect(() => packIntentPayload(payloadBytes)).not.toThrow();
  });
});
