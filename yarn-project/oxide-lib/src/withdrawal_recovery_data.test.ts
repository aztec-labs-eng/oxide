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

function chunks(data: WithdrawalRecoveryData, index = 0) {
  return chunkRecoveryData(encodeRecoveryData(data, index));
}

describe('withdrawal recovery data', () => {
  it('fits a plain withdrawal in one chunk and preserves every field', () => {
    const input = recoveryData();
    const inputChunks = chunks(input, 3);
    expect(inputChunks).toHaveLength(1);
    const [encoded] = assembleRecoveryData(inputChunks);
    expect(encoded.withdrawalIndex).toBe(3);
    expect(decodeRecoveryData(encoded)).toEqual(input);
  });

  it.each([306, 307, 616, 617])('round-trips a %i-byte body across chunk boundaries', bodyLength => {
    // 152 fixed bytes, including both payload lengths.
    const input = recoveryData({ userPayload: Buffer.alloc(bodyLength - 152, 0xa5) });
    const encoded = encodeRecoveryData(input, 0);
    expect(encoded.body).toHaveLength(bodyLength);
    const inputChunks = chunks(input);
    // A 4-byte header precedes the body.
    expect(inputChunks).toHaveLength(Math.ceil((4 + bodyLength) / RECOVERY_CHUNK_BYTES));
    expect(decodeRecoveryData(assembleRecoveryData(inputChunks)[0])).toEqual(input);
  });

  it('separates consecutive withdrawals with identical continuation chunks', () => {
    const large = recoveryData({ userPayload: Buffer.alloc(700, 9) }, Buffer.from('private secret'));
    const assembled = assembleRecoveryData([...chunks(large, 0), ...chunks(recoveryData(), 1), ...chunks(large, 2)]);
    expect(assembled.map(a => a.withdrawalIndex)).toEqual([0, 1, 2]);
    expect(decodeRecoveryData(assembled[2])).toEqual(large);
  });

  it('rejects missing chunks and duplicate indices', () => {
    expect(() => assembleRecoveryData(chunks(recoveryData({ userPayload: Buffer.alloc(700) })).slice(0, -1))).toThrow(
      /needs 3 chunks/,
    );
    expect(() => assembleRecoveryData([...chunks(recoveryData()), ...chunks(recoveryData())])).toThrow(/Duplicate/);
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
    expect(() => assembleRecoveryData([packBytesToFields(Buffer.of(2, 0, 0, 0), RECOVERY_CHUNK_FIELDS)])).toThrow(
      /version/,
    );
  });

  it('rejects invalid amounts, tips, signatures, indices, and oversized data', () => {
    expect(() => encodeRecoveryData(recoveryData({ amount: MAX_AMOUNT + 1n }), 0)).toThrow(/128 bits/);
    expect(() => encodeRecoveryData(recoveryData({ proverTip: MAX_AMOUNT + 1n }), 0)).toThrow(/tip/);
    const withdrawalSignature = { ...finalizationData().withdrawalSignature, sLo: new Fr(1n << 128n) };
    expect(() => encodeRecoveryData(recoveryData({ withdrawalSignature }), 0)).toThrow(/128 bits/);
    expect(() => encodeRecoveryData(recoveryData(), 256)).toThrow(/one byte/);
    expect(() => encodeRecoveryData(recoveryData({ userPayload: Buffer.alloc(65535) }), 0)).toThrow(/65535/);
  });

  it('rejects truncated bodies and trailing bytes', () => {
    const encoded = encodeRecoveryData(recoveryData(), 4);
    expect(() => decodeRecoveryData({ ...encoded, body: encoded.body.subarray(0, 50) })).toThrow();
    expect(() => decodeRecoveryData({ ...encoded, body: Buffer.concat([encoded.body, Buffer.of(0)]) })).toThrow(
      /Trailing/,
    );
  });
});
