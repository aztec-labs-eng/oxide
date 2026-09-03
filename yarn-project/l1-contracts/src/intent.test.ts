import { MAX_SIPA_INTENT_PAYLOAD_BYTES, packIntentPayload } from '@oxide/oxide-lib/intent_payload.js';

import { describe, expect, test } from '@jest/globals';
import type { Hex } from 'viem';

import type { UserArg } from './account_registry.js';
import {
  NO_TERMS_COMMITMENT,
  type RegistrationIntent,
  type RegistrationProofs,
  decodeIntentPayload,
  decodeRegistrationIntentData,
  decodeRegistrationProofs,
  decodeUserRecord,
  encodeDepositIntentData,
  encodeIntentPayload,
  encodeRegistrationIntentData,
  encodeRegistrationProofs,
  encodeUserRecord,
  hashSignedTerms,
} from './intent.js';

const RECIPIENT_COMMITMENT = `0x${'ab'.repeat(32)}` as Hex;

const OWNER = '0x1111111111111111111111111111111111111111' as const;
const USER: UserArg = {
  nameHash: `0x${'11'.repeat(32)}`,
  l2Address: `0x${'22'.repeat(32)}`,
  rollupVersion: 4n,
  publicKey: { x: 123n, y: 456n },
  resolverOperator: '0x2222222222222222222222222222222222222222',
  resolver: '0x0000000000000000000000000000000000000000',
};

const INTENT: RegistrationIntent = {
  owner: OWNER,
  user: USER,
  beneficiaryId: 7n,
  recipientCommitment: RECIPIENT_COMMITMENT,
  termsCommitment: NO_TERMS_COMMITMENT,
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

/** The intent matching `SIGNED_TERMS_PROOFS`: it commits to the terms the sweep presents. */
const SIGNED_TERMS_INTENT: RegistrationIntent = {
  ...INTENT,
  termsCommitment: hashSignedTerms(USER.nameHash, OWNER, SIGNED_TERMS_PROOFS.signedTerms),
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

  test('user record round-trips', () => {
    const recordData = encodeUserRecord(OWNER, USER);
    expect(decodeUserRecord(recordData)).toEqual({ owner: OWNER, user: USER });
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

  test('hashSignedTerms depends only on the term values, not the signature', () => {
    const terms = SIGNED_TERMS_PROOFS.signedTerms;
    const commitment = hashSignedTerms(USER.nameHash, OWNER, terms);
    expect(hashSignedTerms(USER.nameHash, OWNER, { ...terms, signature: `0x${'11'.repeat(65)}` })).toBe(commitment);
    expect(hashSignedTerms(USER.nameHash, OWNER, { ...terms, fee: terms.fee + 1n })).not.toBe(commitment);
  });

  test('hashSignedTerms rejects unsigned terms', () => {
    const terms = SIGNED_TERMS_PROOFS.signedTerms;
    expect(() => hashSignedTerms(USER.nameHash, OWNER, { ...terms, signature: '0x' })).toThrow(
      'Cannot commit to unsigned terms',
    );
  });

  // Registration is the largest intent, and its worst case is operator-signed terms — the terms
  // signature is present only then, and it is what pushes the payload closest to the cap. The
  // broadcaster's payload array is fixed-size, so a payload that outgrows it makes registration
  // unbroadcastable rather than merely expensive, and only this shape reveals it: the terms-less
  // payload has ~96 bytes more slack and stays under a cap the signed one has already passed.
  test('the largest registration payload fits the broadcaster capacity', () => {
    const payload = encodeIntentPayload(
      encodeRegistrationIntentData(SIGNED_TERMS_INTENT),
      encodeRegistrationProofs(SIGNED_TERMS_PROOFS),
    );
    // `encodeIntentPayload` returns hex; the cap is in bytes, which is what `packIntentPayload` checks.
    const payloadBytes = Buffer.from(payload.slice(2), 'hex');
    expect(payloadBytes.length).toBeLessThanOrEqual(MAX_SIPA_INTENT_PAYLOAD_BYTES);
    expect(() => packIntentPayload(payloadBytes)).not.toThrow();
  });
});
