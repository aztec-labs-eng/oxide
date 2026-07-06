import { AztecAddress } from '@aztec/aztec.js/addresses';
import { BlockNumber } from '@aztec/foundation/branded-types';

import { describe, expect, it } from '@jest/globals';

import { type L2LogCursor, LogCursorSources } from '../state/types.js';
import { resolveWithdrawalStartBlock } from './cursor.js';

const L2_TOKEN = AztecAddress.fromStringUnsafe(`0x${'11'.repeat(32)}`);
const CURSOR_KEY = {
  source: LogCursorSources.withdrawalDiscovery,
  networkName: 'rollup-4',
  address: L2_TOKEN,
} as const;

describe('resolveWithdrawalStartBlock', () => {
  it('uses the existing withdrawal cursor on restart', async () => {
    const writes: L2LogCursor[] = [];
    const store = {
      getL2Cursor: () => Promise.resolve({ ...CURSOR_KEY, blockNumber: 100n }),
      upsertL2Cursor: (cursor: L2LogCursor) => {
        writes.push(cursor);
        return Promise.resolve();
      },
    };
    const node = {
      getBlockNumber: (_tip?: string) => Promise.resolve(BlockNumber(125)),
    };

    const fromBlock = await resolveWithdrawalStartBlock(store, node, {
      l2Token: L2_TOKEN,
      rollupVersion: 4n,
    });

    expect(fromBlock).toBe(100);
    expect(writes).toHaveLength(0);
  });

  it('seeds a fresh state DB at the current proven block', async () => {
    const writes: L2LogCursor[] = [];
    const store = {
      getL2Cursor: () => Promise.resolve(undefined),
      upsertL2Cursor: (cursor: L2LogCursor) => {
        writes.push(cursor);
        return Promise.resolve();
      },
    };
    const node = {
      getBlockNumber: (_tip?: string) => Promise.resolve(BlockNumber(125)),
    };

    const fromBlock = await resolveWithdrawalStartBlock(store, node, {
      l2Token: L2_TOKEN,
      rollupVersion: 4n,
    });

    expect(fromBlock).toBe(125);
    expect(writes).toMatchObject([{ ...CURSOR_KEY, blockNumber: 125n }]);
  });

  it('throws when the stored cursor block is outside the safe integer range', async () => {
    const store = {
      getL2Cursor: () => Promise.resolve({ ...CURSOR_KEY, blockNumber: BigInt(Number.MAX_SAFE_INTEGER) + 1n }),
      upsertL2Cursor: () => Promise.resolve(),
    };
    const node = {
      getBlockNumber: (_tip?: string) => Promise.resolve(BlockNumber(125)),
    };

    await expect(resolveWithdrawalStartBlock(store, node, { l2Token: L2_TOKEN, rollupVersion: 4n })).rejects.toThrow(
      /outside the supported block number range/,
    );
  });
});
