import { type L1TxState, TxUtilsState } from '@aztec/ethereum/l1-tx-utils';

import { describe, expect, it } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Hex } from 'viem';

import { openSqliteStateStore } from './sqlite_store.js';
import { TEST_RELAYER_DEPLOYMENT } from './test_fixtures.js';
import type { StateStore } from './types.js';

const ACCOUNT = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
const ACCOUNT_B = '0xb0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';

function makeState(id: number, overrides: Partial<L1TxState> = {}): L1TxState {
  return {
    id,
    txHashes: [`0x${(id + 1).toString(16).padStart(64, '0')}` as Hex],
    cancelTxHashes: [],
    gasLimit: 100_000n,
    gasPrice: { maxFeePerGas: 10_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n },
    txConfigOverrides: { gasLimit: 100_000n },
    request: { to: `0x${'aa'.repeat(20)}` as Hex, data: '0xabcd', value: 0n },
    status: TxUtilsState.SENT,
    nonce: id,
    sentAtL1Ts: new Date('2026-06-01T00:00:00.000Z'),
    lastSentAtL1Ts: new Date('2026-06-01T00:00:05.000Z'),
    blobInputs: undefined,
    ...overrides,
  };
}

describe('SqliteStateStore L1TxStore', () => {
  it('round-trips an L1TxState including bigint and Date fields', async () => {
    await withSqliteStore(async store => {
      const original = makeState(0);
      await store.saveState(ACCOUNT, original);

      const loaded = await store.loadState(ACCOUNT, 0);
      expect(loaded).toBeDefined();
      expect(loaded!.nonce).toBe(0);
      expect(loaded!.gasLimit).toBe(100_000n);
      expect(loaded!.gasPrice.maxFeePerGas).toBe(10_000_000_000n);
      expect(loaded!.gasPrice.maxPriorityFeePerGas).toBe(1_000_000_000n);
      expect(loaded!.sentAtL1Ts.toISOString()).toBe('2026-06-01T00:00:00.000Z');
      expect(loaded!.lastSentAtL1Ts.toISOString()).toBe('2026-06-01T00:00:05.000Z');
      expect(loaded!.request.value).toBe(0n);
      expect(loaded!.status).toBe(TxUtilsState.SENT);
      expect(loaded!.blobInputs).toBeUndefined();
    });
  });

  it('round-trips a mined state with a receipt that contains bigints', async () => {
    await withSqliteStore(async store => {
      const state = makeState(0, {
        status: TxUtilsState.MINED,
        receipt: {
          status: 'success',
          blockNumber: 123_456n,
          gasUsed: 21_000n,
          effectiveGasPrice: 5_000_000_000n,
          // The adapter only round-trips JSON, so a partial receipt is enough here.
        } as L1TxState['receipt'],
      });
      await store.saveState(ACCOUNT, state);
      const loaded = await store.loadState(ACCOUNT, 0);
      expect(loaded?.status).toBe(TxUtilsState.MINED);
      expect(loaded?.receipt?.status).toBe('success');
      expect(loaded?.receipt?.blockNumber).toBe(123_456n);
      expect(loaded?.receipt?.gasUsed).toBe(21_000n);
    });
  });

  it('upserts on conflict for the same (account, id)', async () => {
    await withSqliteStore(async store => {
      await store.saveState(ACCOUNT, makeState(0));
      await store.saveState(ACCOUNT, makeState(0, { status: TxUtilsState.MINED }));
      const loaded = await store.loadState(ACCOUNT, 0);
      expect(loaded?.status).toBe(TxUtilsState.MINED);
    });
  });

  it('lists all states for an account in id order', async () => {
    await withSqliteStore(async store => {
      await store.saveState(ACCOUNT, makeState(1));
      await store.saveState(ACCOUNT, makeState(0));
      await store.saveState(ACCOUNT, makeState(2));
      const states = await store.loadStates(ACCOUNT);
      expect(states.map(s => s.id)).toEqual([0, 1, 2]);
    });
  });

  it('keeps states and id sequences isolated per account', async () => {
    await withSqliteStore(async store => {
      await store.saveState(ACCOUNT, makeState(0));
      await store.saveState(ACCOUNT_B, makeState(0, { status: TxUtilsState.MINED }));

      // The same id under different accounts are distinct rows.
      expect((await store.loadState(ACCOUNT, 0))?.status).toBe(TxUtilsState.SENT);
      expect((await store.loadState(ACCOUNT_B, 0))?.status).toBe(TxUtilsState.MINED);
      expect(await store.loadStates(ACCOUNT)).toHaveLength(1);

      // Id sequences advance independently per account.
      expect(await store.consumeNextStateId(ACCOUNT)).toBe(0);
      expect(await store.consumeNextStateId(ACCOUNT)).toBe(1);
      expect(await store.consumeNextStateId(ACCOUNT_B)).toBe(0);

      expect((await store.getAllAccounts()).sort()).toEqual([ACCOUNT, ACCOUNT_B].sort());
    });
  });

  it('returns nothing for an unknown account and treats an empty delete as a no-op', async () => {
    await withSqliteStore(async store => {
      expect(await store.loadState(ACCOUNT, 99)).toBeUndefined();
      expect(await store.loadStates(ACCOUNT)).toHaveLength(0);

      await store.saveState(ACCOUNT, makeState(0));
      await store.deleteState(ACCOUNT);
      expect((await store.loadStates(ACCOUNT)).map(s => s.id)).toEqual([0]);
    });
  });

  it('issues monotonic state ids per account that survive deletes', async () => {
    await withSqliteStore(async store => {
      const ids = [
        await store.consumeNextStateId(ACCOUNT),
        await store.consumeNextStateId(ACCOUNT),
        await store.consumeNextStateId(ACCOUNT),
      ];
      expect(ids).toEqual([0, 1, 2]);

      await store.saveState(ACCOUNT, makeState(0));
      await store.deleteState(ACCOUNT, 0);
      // The next id must still advance, not roll back to 0 just because the row was deleted.
      expect(await store.consumeNextStateId(ACCOUNT)).toBe(3);
    });
  });

  it('survives a reopen with the same state path', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'oxide-relayer-l1-store-'));
    const file = path.join(dir, 'state.sqlite3');
    try {
      const first = await openSqliteStateStore(file, TEST_RELAYER_DEPLOYMENT);
      await first.saveState(ACCOUNT, makeState(0));
      const idBeforeClose = await first.consumeNextStateId(ACCOUNT);
      await first.close();

      const second = await openSqliteStateStore(file, TEST_RELAYER_DEPLOYMENT);
      const reloaded = await second.loadStates(ACCOUNT);
      expect(reloaded).toHaveLength(1);
      expect(reloaded[0].nonce).toBe(0);
      // Seq continues from where it left off.
      expect(await second.consumeNextStateId(ACCOUNT)).toBe(idBeforeClose + 1);
      await second.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('deletes specific states and clears all states for an account', async () => {
    await withSqliteStore(async store => {
      await store.saveState(ACCOUNT, makeState(0));
      await store.saveState(ACCOUNT, makeState(1));
      await store.saveState(ACCOUNT, makeState(2));

      await store.deleteState(ACCOUNT, 0, 2);
      expect((await store.loadStates(ACCOUNT)).map(s => s.id)).toEqual([1]);

      await store.clearStates(ACCOUNT);
      expect(await store.loadStates(ACCOUNT)).toHaveLength(0);
    });
  });

  it('lowercases the account key so address casing does not split states', async () => {
    await withSqliteStore(async store => {
      await store.saveState(ACCOUNT.toUpperCase(), makeState(0));
      const loaded = await store.loadState(ACCOUNT, 0);
      expect(loaded?.id).toBe(0);
    });
  });
});

async function withSqliteStore(fn: (store: StateStore) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'oxide-relayer-l1-store-'));
  const store = await openSqliteStateStore(path.join(dir, 'state.sqlite3'), TEST_RELAYER_DEPLOYMENT);
  try {
    await fn(store);
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
}
