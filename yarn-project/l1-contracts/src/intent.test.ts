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
import { R1_INSTALL_CALL_GAS_BASE, R1_INSTALL_CALL_GAS_PER_WORD, r1InstallCallGas } from './r1_install.js';

const [SMALL_TIER, LARGE_TIER] = SIPA_INTENT_BROADCAST_TIERS;

const RECIPIENT_COMMITMENT = `0x${'ab'.repeat(32)}` as Hex;
const NAME_PORTAL_RECIPIENT = `0x${'ac'.repeat(32)}` as Hex;

const OWNER = '0x1111111111111111111111111111111111111111' as const;
const BENEFICIARY = '0x3333333333333333333333333333333333333333' as const;
const NAME_HASH = `0x${'11'.repeat(32)}` as Hex;
const RECORD: UserRecordArg = {
  l2Address: `0x${'22'.repeat(32)}`,
  rollupVersion: 4n,
  publicKey: { x: 123n, y: 456n },
  resolverOperator: '0x2222222222222222222222222222222222222222',
};

const INTENT: RegistrationIntent = {
  owner: OWNER,
  nameHash: NAME_HASH,
  record: RECORD,
  fee: 1n,
  beneficiary: BENEFICIARY,
  recipientCommitment: RECIPIENT_COMMITMENT,
  namePortalRecipient: NAME_PORTAL_RECIPIENT,
};

const PROOFS: RegistrationProofs = {
  consentSig: `0x${'cd'.repeat(65)}`,
  bootstrap: '0x4444444444444444444444444444444444444444',
  domainAuth: { nonce: 7n, deadline: 111n, signature: `0x${'ef'.repeat(65)}` },
  signedTerms: { fee: 0n, minDeposit: 0n, nonce: 0n, deadline: 0n, signature: '0x' },
  r1Install: {
    qx: `0x${'aa'.repeat(32)}`,
    qy: `0x${'bb'.repeat(32)}`,
    metadata: '0x',
    signature: `0x${'dc'.repeat(65)}`,
  },
};

/** The worst-case registration proofs: the operator signed the terms, so every signature is present. */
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

  test('registration record round-trips', () => {
    const recordData = encodeRegistrationRecord(OWNER, NAME_HASH, RECORD);
    expect(decodeRegistrationRecord(recordData)).toEqual({ owner: OWNER, nameHash: NAME_HASH, record: RECORD });
  });

  test('registration intent round-trips', () => {
    const intentData = encodeRegistrationIntentData(INTENT);
    expect(decodeRegistrationIntentData(intentData)).toEqual(INTENT);
  });

  // The payment is committed next to the record: the SIPA base pays exactly these values, so a different fee or a
  // different funder is a different SIPA address the payer never funded, and no controller can re-price the one
  // they did.
  test('the fee and the beneficiary change the intent bytes the SIPA address commits to', () => {
    const base = encodeRegistrationIntentData(INTENT);
    expect(encodeRegistrationIntentData({ ...INTENT, fee: 2n })).not.toBe(base);
    const other = '0x4444444444444444444444444444444444444444' as const;
    expect(encodeRegistrationIntentData({ ...INTENT, beneficiary: other })).not.toBe(base);
    expect(decodeRegistrationIntentData(encodeRegistrationIntentData({ ...INTENT, beneficiary: other }))).toEqual({
      ...INTENT,
      beneficiary: other,
    });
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

  // Registration is the largest intent, and its worst case is operator-signed terms — the terms signature is present
  // only then, and it is what pushes the payload closest to the cap. The broadcaster's payload array is fixed-size,
  // so a payload that outgrows it makes registration unbroadcastable rather than merely expensive, and only this
  // shape reveals it: the terms-less payload has ~96 bytes more slack.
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
  test('the largest registration payload measures 1632 bytes, 53 of the large tier 80 fields', () => {
    const payload = registrationPayload(INTENT, SIGNED_TERMS_PROOFS);
    expect(payload.length).toBe(1632);
    expect(Math.ceil(payload.length / BYTES_PER_FIELD)).toBe(53);
    expect(LARGE_TIER.fields).toBe(80);
  });

  test('the r1 install call gas counts metadata in whole words plus the length word', () => {
    expect(r1InstallCallGas('0x')).toBe(R1_INSTALL_CALL_GAS_BASE);
    expect(r1InstallCallGas(`0x${'00'.repeat(31)}`)).toBe(R1_INSTALL_CALL_GAS_BASE + R1_INSTALL_CALL_GAS_PER_WORD);
    expect(r1InstallCallGas(`0x${'00'.repeat(32)}`)).toBe(R1_INSTALL_CALL_GAS_BASE + 2n * R1_INSTALL_CALL_GAS_PER_WORD);
    expect(r1InstallCallGas(`0x${'00'.repeat(33)}`)).toBe(R1_INSTALL_CALL_GAS_BASE + 3n * R1_INSTALL_CALL_GAS_PER_WORD);
  });
});
