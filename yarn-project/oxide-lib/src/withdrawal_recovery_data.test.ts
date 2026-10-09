import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { describe, expect, it } from '@jest/globals';

import { packBytesToFields } from './field_bytes.js';
import { encodePlainWithdrawalPayload } from './plain_withdrawal.js';
import type { WithdrawalFinalizationData } from './withdrawal_finalization_data.js';
import {
  RECOVERY_CHUNK_BYTES,
  RECOVERY_CHUNK_FIELDS,
  type WithdrawalRecoveryData,
  assembleRecoveryData,
  chunkRecoveryData,
  decodeRecoveryData,
  encodeRecoveryData,
} from './withdrawal_recovery_data.js';

const MAX_AMOUNT = (1n << 128n) - 1n;

function finalizationData(overrides: Partial<WithdrawalFinalizationData> = {}): WithdrawalFinalizationData {
  return {
    executor: EthAddress.fromNumber(1),
    amount: MAX_AMOUNT,
    proverTip: 100n,
    randomness: Fr.random(),
    withdrawalSignature: { sLo: new Fr((1n << 128n) - 1n), sHi: Fr.ONE, rLo: Fr.ZERO, rHi: new Fr(7) },
    userPayload: encodePlainWithdrawalPayload({ recipient: EthAddress.fromNumber(2), relayerTip: 3n }),
    ...overrides,
  };
}

function recoveryData(
  overrides: Partial<WithdrawalFinalizationData> = {},
  meta = Buffer.alloc(0),
): WithdrawalRecoveryData {
  return { finalizationData: finalizationData(overrides), meta };
}

function chunks(data: WithdrawalRecoveryData) {
  return chunkRecoveryData(encodeRecoveryData(data));
}

describe('withdrawal recovery data', () => {
  it('fits a plain withdrawal in one chunk and preserves every field', () => {
    const input = recoveryData();
    const inputChunks = chunks(input);
    expect(inputChunks).toHaveLength(1);
    const [encoded] = assembleRecoveryData(inputChunks);
    expect(decodeRecoveryData(encoded)).toEqual(input);
  });

  it.each([307, 308, 617, 618])('round-trips a %i-byte body across chunk boundaries', bodyLength => {
    // 152 fixed bytes, including both payload lengths.
    const input = recoveryData({ userPayload: Buffer.alloc(bodyLength - 152, 0xa5) });
    expect(encodeRecoveryData(input)).toHaveLength(bodyLength);
    const inputChunks = chunks(input);
    // A 3-byte header precedes the body.
    expect(inputChunks).toHaveLength(Math.ceil((3 + bodyLength) / RECOVERY_CHUNK_BYTES));
    expect(decodeRecoveryData(assembleRecoveryData(inputChunks)[0])).toEqual(input);
  });

  it('separates consecutive withdrawals, including identical ones', () => {
    const large = recoveryData({ userPayload: Buffer.alloc(700, 9) }, Buffer.from('private secret'));
    const small = recoveryData();
    const assembled = assembleRecoveryData([...chunks(large), ...chunks(small), ...chunks(large)]);
    expect(assembled.map(decodeRecoveryData)).toEqual([large, small, large]);
  });

  it('rejects missing chunks', () => {
    expect(() => assembleRecoveryData(chunks(recoveryData({ userPayload: Buffer.alloc(700) })).slice(0, -1))).toThrow(
      /needs 3 chunks/,
    );
  });

  it('rejects nonzero padding, noncanonical fields, and unknown versions', () => {
    const [first] = chunks(recoveryData());
    const badPadding = [...first];
    badPadding[9] = Fr.ONE;
    expect(() => assembleRecoveryData([badPadding])).toThrow(/padding/);
    const badField = [...first];
    badField[9] = new Fr(1n << 248n);
    expect(() => assembleRecoveryData([badField])).toThrow(/high byte/);
    expect(() => assembleRecoveryData([first.slice(1)])).toThrow(/10 fields/);
    expect(() => assembleRecoveryData([packBytesToFields(Buffer.of(2, 0, 0), RECOVERY_CHUNK_FIELDS)])).toThrow(
      /version/,
    );
  });

  it('rejects invalid amounts, tips, signatures, and oversized data', () => {
    expect(() => encodeRecoveryData(recoveryData({ amount: MAX_AMOUNT + 1n }))).toThrow(/128 bits/);
    expect(() => encodeRecoveryData(recoveryData({ proverTip: MAX_AMOUNT + 1n }))).toThrow(/tip/);
    const withdrawalSignature = { ...finalizationData().withdrawalSignature, sLo: new Fr(1n << 128n) };
    expect(() => encodeRecoveryData(recoveryData({ withdrawalSignature }))).toThrow(/128 bits/);
    expect(() => encodeRecoveryData(recoveryData({ userPayload: Buffer.alloc(65535) }))).toThrow(/65535/);
  });

  it('rejects truncated bodies and trailing bytes', () => {
    const encoded = encodeRecoveryData(recoveryData());
    expect(() => decodeRecoveryData(encoded.subarray(0, 50))).toThrow();
    expect(() => decodeRecoveryData(Buffer.concat([encoded, Buffer.of(0)]))).toThrow(/Trailing/);
  });
});
