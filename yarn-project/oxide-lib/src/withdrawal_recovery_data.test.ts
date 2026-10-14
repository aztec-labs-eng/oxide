import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { describe, expect, it } from '@jest/globals';

import { encodePlainWithdrawalPayload } from './plain_withdrawal_executor.js';
import type { WithdrawalFinalizationData } from './withdrawal_finalization_data.js';
import {
  RECOVERY_CHUNK_BYTES,
  RECOVERY_CHUNK_FIELDS,
  assembleRecoveryData,
  chunkRecoveryData,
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

describe('withdrawal recovery data', () => {
  it('fits a plain withdrawal in one chunk and preserves every field', () => {
    const input = finalizationData();
    const inputChunks = chunkRecoveryData(input);
    expect(inputChunks).toHaveLength(1);
    expect(assembleRecoveryData(inputChunks)).toEqual([input]);
  });

  it.each([310, 311, 620, 621])('round-trips a %i-byte body across chunk boundaries', bodyLength => {
    // 150 fixed bytes, including the payload length.
    const input = finalizationData({ userPayload: Buffer.alloc(bodyLength - 150, 0xa5) });
    const inputChunks = chunkRecoveryData(input);
    expect(inputChunks).toHaveLength(Math.ceil(bodyLength / RECOVERY_CHUNK_BYTES));
    expect(assembleRecoveryData(inputChunks)).toEqual([input]);
  });

  it('separates consecutive withdrawals, including identical ones', () => {
    const large = finalizationData({ userPayload: Buffer.alloc(700, 9) });
    const small = finalizationData();
    const assembled = assembleRecoveryData([
      ...chunkRecoveryData(large),
      ...chunkRecoveryData(small),
      ...chunkRecoveryData(large),
    ]);
    expect(assembled).toEqual([large, small, large]);
  });

  it('rejects missing chunks', () => {
    const inputChunks = chunkRecoveryData(finalizationData({ userPayload: Buffer.alloc(700) }));
    expect(() => assembleRecoveryData(inputChunks.slice(0, -1))).toThrow(/beyond buffer length/);
  });

  it('rejects nonzero padding, noncanonical fields, and a chunk of zeros', () => {
    const [first] = chunkRecoveryData(finalizationData());
    const badPadding = [...first];
    badPadding[9] = Fr.ONE;
    expect(() => assembleRecoveryData([badPadding])).toThrow(/padding/);
    const badField = [...first];
    badField[9] = new Fr(1n << 248n);
    expect(() => assembleRecoveryData([badField])).toThrow(/high byte/);
    expect(() => assembleRecoveryData([first.slice(1)])).toThrow(/10 fields/);
    expect(() => assembleRecoveryData([first, Array(RECOVERY_CHUNK_FIELDS).fill(Fr.ZERO)])).toThrow(/executor/);
  });

  it('rejects invalid amounts, tips, signatures, and oversized data', () => {
    expect(() => chunkRecoveryData(finalizationData({ amount: MAX_AMOUNT + 1n }))).toThrow(/128 bits/);
    expect(() => chunkRecoveryData(finalizationData({ proverTip: MAX_AMOUNT + 1n }))).toThrow(/tip/);
    const withdrawalSignature = { ...finalizationData().withdrawalSignature, sLo: new Fr(1n << 128n) };
    expect(() => chunkRecoveryData(finalizationData({ withdrawalSignature }))).toThrow(/128 bits/);
    expect(() => chunkRecoveryData(finalizationData({ userPayload: Buffer.alloc(65536) }))).toThrow(/65535/);
  });
});
