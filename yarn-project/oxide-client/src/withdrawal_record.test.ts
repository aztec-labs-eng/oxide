import { Fr } from '@aztec/aztec.js/fields';
import { EthAddress } from '@aztec/foundation/eth-address';

import { describe, expect, it } from '@jest/globals';

import { PermanentError } from './errors.js';
import type { WithdrawInitiation } from './utils/withdrawal.js';
import { type DecodedWithdrawEvent, fromInitiation, fromWithdrawEvent } from './withdrawal_record.js';

/* eslint-disable camelcase -- the event's members carry the Noir struct's own spelling. */

const RECIPIENT = EthAddress.fromString(`0x${'ab'.repeat(20)}`);

describe('fromWithdrawEvent', () => {
  it('reads the record the event carries', () => {
    const event: DecodedWithdrawEvent = {
      l1_recipient: RECIPIENT,
      amount: 1_000n,
      processor_tip: 70n,
      prover_tip: 30n,
      randomness: 0x1234n,
      signature: { s_lo: 1n, s_hi: 2n, r_lo: 3n, r_hi: 4n },
    };
    expect(fromWithdrawEvent(event)).toEqual({
      l1Recipient: RECIPIENT,
      amount: 1_000n,
      processorTip: 70n,
      proverTip: 30n,
      randomness: new Fr(0x1234n),
      signature: { sLo: new Fr(1n), sHi: new Fr(2n), rLo: new Fr(3n), rHi: new Fr(4n) },
    });
  });
});

describe('fromInitiation permanent errors', () => {
  it('throws PermanentError when the withdrawal index is out of range', () => {
    const initiation = {
      tokenOperation: { withdrawals: [] },
      signOutput: { withdrawalSignatures: [] },
    } as unknown as WithdrawInitiation;
    expect(() => fromInitiation(initiation, 0)).toThrow(PermanentError);
  });

  it('throws PermanentError when the withdrawal signature is missing at the index', () => {
    const initiation = {
      tokenOperation: { withdrawals: [{}] },
      signOutput: { withdrawalSignatures: [] },
    } as unknown as WithdrawInitiation;
    expect(() => fromInitiation(initiation, 0)).toThrow(PermanentError);
  });
});
