import { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import { MAX_PRIVATE_LOGS_PER_TX } from '@aztec-labs/constants';

import { describe, expect, it } from '@jest/globals';

import type { WithdrawOperation } from './l2_operations.js';
import {
  assertRecoveryChunksFitInTx,
  buildRecoveryData,
  buildSimulationFinalizationData,
} from './submitted_withdrawal.js';

/** A withdrawal with a 64-byte user payload, the size of a plain withdrawal executor's. */
async function withdrawal(recoveryMemo?: Buffer): Promise<WithdrawOperation> {
  return {
    kind: 'withdraw',
    from: await AztecAddress.random(),
    executor: EthAddress.random(),
    userPayload: Buffer.alloc(64),
    amount: 100n,
    proverTip: 0n,
    recoveryMemo,
  };
}

describe('buildRecoveryData', () => {
  it('pairs each withdrawal with its finalization data and its memo, empty if omitted', async () => {
    const ops = [await withdrawal(Buffer.from('memo')), await withdrawal()];
    const finalizationData = ops.map(buildSimulationFinalizationData);
    expect(buildRecoveryData(ops, finalizationData)).toEqual([
      { finalizationData: finalizationData[0], memo: Buffer.from('memo') },
      { finalizationData: finalizationData[1], memo: Buffer.alloc(0) },
    ]);
  });
});

describe('assertRecoveryChunksFitInTx', () => {
  it('counts the chunks of the memos', async () => {
    // The withdrawal has space for a 158-byte memo in its one chunk. A 159-byte memo needs a second chunk.
    const ops = await Promise.all(
      Array.from({ length: MAX_PRIVATE_LOGS_PER_TX / 2 }, () => withdrawal(Buffer.alloc(159))),
    );
    expect(() => assertRecoveryChunksFitInTx(ops)).not.toThrow();
    const overLimit = [...ops, await withdrawal()];
    expect(() => assertRecoveryChunksFitInTx(overLimit)).toThrow(
      `needs ${MAX_PRIVATE_LOGS_PER_TX + 1} private logs, over the ${MAX_PRIVATE_LOGS_PER_TX}-log tx limit`,
    );
  });
});
