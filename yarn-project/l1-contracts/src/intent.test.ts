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
} from './intent.js';

const RECIPIENT_COMMITMENT = `0x${'ab'.repeat(32)}` as Hex;

const RECORD: RegistrationRecord = {
  nameHash: `0x${'11'.repeat(32)}`,
  owner: '0x1111111111111111111111111111111111111111',
  publicKey: { x: 123n, y: 456n },
  l2Address: `0x${'22'.repeat(32)}`,
  resolver: '0x2222222222222222222222222222222222222222',
  rollupVersion: 4n,
  beneficiaryId: 7n,
  recipientCommitment: RECIPIENT_COMMITMENT,
};

const PROOFS: RegistrationProofs = {
  consentSig: `0x${'cd'.repeat(65)}`,
  domainAuth: { nonce: 7n, deadline: 111n, signature: `0x${'ef'.repeat(65)}` },
  signedTerms: { fee: 0n, minDeposit: 0n, nonce: 0n, deadline: 0n, signature: '0x' },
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
    const intentData = encodeRegistrationRecord(RECORD);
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
});
