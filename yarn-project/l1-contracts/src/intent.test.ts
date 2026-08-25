import { describe, expect, test } from '@jest/globals';
import type { Hex } from 'viem';

import {
  type RegistrationProofs,
  type RegistrationRecord,
  decodeIntentPayload,
  decodeRegistrationProofs,
  decodeRegistrationRecord,
  encodeDepositIntentData,
  encodeIntentPayload,
  encodeRegistrationProofs,
  encodeRegistrationRecord,
  registrationConsentDigest,
} from './intent.js';

const RECIPIENT_COMMITMENT = `0x${'ab'.repeat(32)}` as Hex;

const RECORD: RegistrationRecord = {
  nameHash: `0x${'11'.repeat(32)}`,
  owner: '0x1111111111111111111111111111111111111111',
  publicKey: { x: 123n, y: 456n },
  l2Address: `0x${'22'.repeat(32)}`,
  resolver: '0x2222222222222222222222222222222222222222',
  rollupVersion: 4n,
  beneficiaryId: 0n,
  recipientCommitment: RECIPIENT_COMMITMENT,
  terms: '0x3333333333333333333333333333333333333333',
};

const PROOFS: RegistrationProofs = {
  consentSig: `0x${'cd'.repeat(65)}`,
  domainAuth: { nonce: 7n, deadline: 111n, signature: `0x${'ef'.repeat(65)}` },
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
    expect(encodeDepositIntentData(RECIPIENT_COMMITMENT)).toBe(RECIPIENT_COMMITMENT);
  });

  test('registration record is a 320-byte static tuple that round-trips', () => {
    const intentData = encodeRegistrationRecord(RECORD);
    expect((intentData.length - 2) / 2).toBe(320);
    expect(decodeRegistrationRecord(intentData)).toEqual(RECORD);
  });

  test('registration proofs round-trip', () => {
    const proofs = encodeRegistrationProofs(PROOFS);
    expect(decodeRegistrationProofs(proofs)).toEqual(PROOFS);
  });

  test('registration intent payload round-trips through the generic frame', () => {
    const intentData = encodeRegistrationRecord(RECORD);
    const proofs = encodeRegistrationProofs(PROOFS);
    const payload = encodeIntentPayload(intentData, proofs);
    const decoded = decodeIntentPayload(payload);
    expect(decodeRegistrationRecord(decoded.intentData)).toEqual(RECORD);
    expect(decodeRegistrationProofs(decoded.proofs)).toEqual(PROOFS);
  });

  test('consent digest is stable and binds data, chain, and registry', () => {
    const data = encodeRegistrationRecord(RECORD);
    const digest = registrationConsentDigest(data, 1n, RECORD.terms);
    expect(digest).toMatch(/^0x[0-9a-f]{64}$/);
    expect(registrationConsentDigest(data, 1n, RECORD.terms)).toBe(digest);
    expect(registrationConsentDigest(data, 2n, RECORD.terms)).not.toBe(digest);
    expect(registrationConsentDigest(data, 1n, RECORD.owner)).not.toBe(digest);
  });
});
