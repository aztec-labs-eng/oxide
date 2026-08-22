import { describe, expect, it } from '@jest/globals';
import type { Address, Hex } from 'viem';

import {
  EMPTY_FEE_WAIVER,
  type RegistrationSweepPayload,
  decodeRegistrationSweepPayload,
  encodeRegistrationSweep,
  encodeRegistrationSweepPayload,
  encodeSweep,
} from './sipa.js';

const TOKEN = `0x${'11'.repeat(20)}` as Address;
const RELAYER = `0x${'22'.repeat(20)}` as Address;
const SUBSIDY = `0x${'33'.repeat(20)}` as Address;

/** A registration record abi-encodes to a fixed 256 bytes (8 static words); the signatures are 65 bytes each. */
const REGISTRATION_DATA = `0x${'ab'.repeat(256)}` as Hex;
const CONSENT_SIG = `0x${'cd'.repeat(65)}` as Hex;

const WAIVED: RegistrationSweepPayload = {
  registrationData: REGISTRATION_DATA,
  consentSig: CONSENT_SIG,
  domainAuth: { nonce: 7n, deadline: 1234567890n, signature: `0x${'ef'.repeat(65)}` as Hex },
  feeWaiver: { nonce: 9n, deadline: 987654321n, signature: `0x${'12'.repeat(65)}` as Hex },
};

const PAID: RegistrationSweepPayload = {
  registrationData: REGISTRATION_DATA,
  consentSig: CONSENT_SIG,
  domainAuth: { nonce: 1n, deadline: 42n, signature: `0x${'34'.repeat(65)}` as Hex },
  feeWaiver: EMPTY_FEE_WAIVER,
};

describe('registration sweep payload codec', () => {
  it('round-trips the waived-fee payload', () => {
    expect(decodeRegistrationSweepPayload(encodeRegistrationSweepPayload(WAIVED))).toEqual(WAIVED);
  });

  it('round-trips the paid (empty fee waiver) payload', () => {
    expect(decodeRegistrationSweepPayload(encodeRegistrationSweepPayload(PAID))).toEqual(PAID);
  });

  it('encodes the worst case within the transport field capacity', () => {
    // 34 fields * 31 bytes = 1054-byte capacity; the largest real payload (all three 65-byte signatures present) is
    // 992 bytes, which the oxide-lib REGISTRATION_SWEEP_PAYLOAD_FIELDS constant is sized to hold.
    const bytes = (encodeRegistrationSweepPayload(WAIVED).length - 2) / 2;
    expect(bytes).toBe(992);
  });
});

describe('encodeRegistrationSweep', () => {
  it('selects the 7-arg overload, not the plain sweep', () => {
    const registration = encodeRegistrationSweep({
      token: TOKEN,
      relayer: RELAYER,
      subsidyManager: SUBSIDY,
      ...WAIVED,
    });
    const plain = encodeSweep({ token: TOKEN, relayer: RELAYER, subsidyManager: SUBSIDY });
    // Overloads share a name but not a selector; the registration calldata is far longer and starts differently.
    expect(registration.slice(0, 10)).not.toBe(plain.slice(0, 10));
    expect(registration.length).toBeGreaterThan(plain.length);
  });

  it('defaults a missing fee waiver to the empty waiver', () => {
    const withExplicit = encodeRegistrationSweep({
      token: TOKEN,
      relayer: RELAYER,
      subsidyManager: SUBSIDY,
      ...PAID,
    });
    const withOmitted = encodeRegistrationSweep({
      token: TOKEN,
      relayer: RELAYER,
      subsidyManager: SUBSIDY,
      registrationData: PAID.registrationData,
      consentSig: PAID.consentSig,
      domainAuth: PAID.domainAuth,
    });
    expect(withOmitted).toBe(withExplicit);
  });
});
