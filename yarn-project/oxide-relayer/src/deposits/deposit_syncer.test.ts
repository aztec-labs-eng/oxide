import { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Buffer32 } from '@aztec/foundation/buffer';

import type { SanctionsList } from '@oxide/watcher-lib/sanctions';

import { describe, expect, it, jest } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Hex } from 'viem';

import { LogRecorder } from '../log_recorder.js';
import type { RelayerTelemetry } from '../relayer_telemetry.js';
import { openSqliteStateStore } from '../state/sqlite_store.js';
import { TEST_RELAYER_DEPLOYMENT } from '../state/test_fixtures.js';
import { type KnownSIPA, LogCursorSources, type StateStore } from '../state/types.js';
import { DepositSyncer, type DepositSyncerDeps } from './deposit_syncer.js';

const SIPA = EthAddress.random();
const OTHER = EthAddress.random();
const BLOCKED_SIPA = EthAddress.random();
const TOKEN = EthAddress.random();
/** A second watched token, standing in for a swap input the Pool accepts alongside the portal underlying. */
const TOKEN_B = EthAddress.random();

const knownSipaFixture = (sipa: EthAddress, l2LogId: string): KnownSIPA => ({
  registry: EthAddress.random(),
  sipaBroadcaster: AztecAddress.fromStringUnsafe(`0x${'22'.repeat(32)}`),
  l2LogId,
  implementation: EthAddress.random(),
  intentHash: Buffer32.fromString(`0x${'ab'.repeat(32)}`),
  intentPayload: Buffer.from('abcdef', 'hex'),
  recoveryCommitment: Buffer32.fromString(`0x00${'cd'.repeat(31)}`),
  rollupVersion: 4n,
  depositPool: EthAddress.random(),
  resweepable: true,
  sipa,
});

const KNOWN_SIPA = knownSipaFixture(SIPA, '5:0xtx:0');

const LISTED = EthAddress.random();
const sdnList: SanctionsList = { isListed: address => address.equals(LISTED) };

const defaultHash = (n: bigint): Hex => `0x${n.toString(16).padStart(64, '0')}`;

function transfer(
  token: EthAddress,
  to: string,
  txHash: Hex,
  logIndex: number,
  blockNumber: bigint,
  from: EthAddress = OTHER,
  value: bigint = 1n,
) {
  return { token, transactionHash: txHash, blockNumber, logIndex, args: { from: from.toString(), to, value } };
}

/** Balances are keyed by token as well as SIPA, so a token-blind implementation cannot pass these tests. */
function balanceKey(token: EthAddress, sipa: EthAddress | string): string {
  const address = typeof sipa === 'string' ? sipa : sipa.toString();
  return `${token.toString().toLowerCase()}:${address.toLowerCase()}`;
}

/**
 * A fake L1 client: `getBlock` serves both the chain-tip read and the reorg cursor's per-block hash check,
 * `getLogs` serves the unfiltered all-token `TransferIngester` scan, and `readContract` serves `balanceOf`.
 */
function fakeClient(opts: {
  head: bigint;
  hashAt?: (n: bigint) => Hex;
  logs?: ReturnType<typeof transfer>[];
  balances?: Record<string, bigint>;
  onScan?: (params: { fromBlock: bigint; toBlock: bigint }) => void;
}) {
  const hashAt = opts.hashAt ?? defaultHash;
  return {
    getBlock: jest.fn((args?: { blockNumber?: bigint }) => {
      const n = args?.blockNumber ?? opts.head;
      return Promise.resolve({ number: n, hash: hashAt(n) });
    }),
    readContract: jest.fn(({ address, args }: { address: string; args: [string] }) =>
      Promise.resolve(opts.balances?.[`${address.toLowerCase()}:${args[0].toLowerCase()}`] ?? 0n),
    ),
    getLogs: jest.fn(
      ({ address, fromBlock, toBlock }: { address: string[]; fromBlock: bigint; toBlock: bigint; args?: unknown }) => {
        opts.onScan?.({ fromBlock, toBlock });
        const watched = new Set(address.map(a => a.toLowerCase()));
        return Promise.resolve(
          (opts.logs ?? [])
            .filter(
              l =>
                watched.has(l.token.toString().toLowerCase()) && l.blockNumber >= fromBlock && l.blockNumber <= toBlock,
            )
            .map(l => ({ ...l, address: l.token.toString() })),
        );
      },
    ),
  };
}

type SyncerOverrides = Partial<DepositSyncerDeps> & Pick<DepositSyncerDeps, 'publicClient' | 'store'>;

function buildSyncer(deps: SyncerOverrides): DepositSyncer {
  return new DepositSyncer({
    tokens: [TOKEN],
    chainId: 1n,
    logWindow: 1_000n,
    sanctionsList: sdnList,
    ...deps,
  });
}

/** The discovery cursor spans every watched token, keyed by the zero address. */
const cursorKey = { source: LogCursorSources.l1TransferDiscovery, address: EthAddress.ZERO };

describe('DepositSyncer', () => {
  it('advances the discovery cursor to head when no SIPAs are known', async () => {
    await withStore(async store => {
      const syncer = buildSyncer({
        publicClient: fakeClient({ head: 10_000n }) as any,
        store,
      });

      await syncer.runOnce();

      await expect(store.getL1Cursor(cursorKey)).resolves.toMatchObject({ blockNumber: 10_000n });
    });
  });

  it('checks balanceOf for a newly discovered SIPA and schedules a sweep on a nonzero balance', async () => {
    await withStore(async store => {
      await store.upsertKnownSIPA(KNOWN_SIPA);
      const client = fakeClient({ head: 10n, balances: { [balanceKey(TOKEN, SIPA)]: 42n } });
      const syncer = buildSyncer({
        publicClient: client as any,
        store,
      });

      await syncer.runOnce();

      await expect(store.listPendingSIPASweeps()).resolves.toMatchObject([{ sipa: SIPA, token: TOKEN }]);
      await expect(store.listSIPASweepTriggers({ sipa: SIPA, token: TOKEN })).resolves.toMatchObject([
        { source: 'balance', balance: 42n },
      ]);
      await expect(store.getKnownSIPA(SIPA)).resolves.toMatchObject({ lastBalanceCheckedAt: expect.any(Date) });
    });
  });

  it('logs a revalidated sweep at debug and counts it out when the target is already scheduled', async () => {
    await withStore(async store => {
      await store.upsertKnownSIPA(KNOWN_SIPA);
      const recorder = new LogRecorder();
      const build = () =>
        buildSyncer({
          publicClient: fakeClient({ head: 10n, balances: { [balanceKey(TOKEN, SIPA)]: 42n } }) as any,
          store,
          fullRevalidationIntervalMs: 0,
          logger: recorder.logger('deposit-syncer'),
        });

      await expect(build().runOnce()).resolves.toBe(1);
      await expect(build().runOnce()).resolves.toBe(0);

      const lines = recorder.lines.filter(line => line.event === 'deposit_sweep_queued');
      expect(lines.map(line => line.level)).toEqual(['info', 'debug']);
      await expect(store.listPendingSIPASweeps()).resolves.toHaveLength(1);
    });
  });

  it('does not enqueue a new SIPA with zero balance, but still marks it checked', async () => {
    await withStore(async store => {
      await store.upsertKnownSIPA(KNOWN_SIPA);
      const syncer = buildSyncer({
        publicClient: fakeClient({ head: 10n }) as any,
        store,
      });

      await syncer.runOnce();

      await expect(store.listPendingSIPASweeps()).resolves.toHaveLength(0);
      await expect(store.listSIPASweepTriggers()).resolves.toHaveLength(0);
      await expect(store.getKnownSIPA(SIPA)).resolves.toMatchObject({ lastBalanceCheckedAt: expect.any(Date) });
    });
  });

  it('bootstraps a SIPA holding only a non-portal token', async () => {
    await withStore(async store => {
      await store.upsertKnownSIPA(KNOWN_SIPA);
      const client = fakeClient({ head: 10n, balances: { [balanceKey(TOKEN_B, SIPA)]: 42n } });

      await buildSyncer({
        publicClient: client as any,
        store,
        tokens: [TOKEN, TOKEN_B],
      }).runOnce();

      await expect(store.listPendingSIPASweeps()).resolves.toMatchObject([{ sipa: SIPA, token: TOKEN_B }]);
    });
  });

  // One SIPA needs a balance check per watched token; keying the check by SIPA alone must not drop all but the
  // first token's target.
  it('bootstraps one target per token when a SIPA holds several', async () => {
    await withStore(async store => {
      await store.upsertKnownSIPA(KNOWN_SIPA);
      const client = fakeClient({
        head: 10n,
        balances: { [balanceKey(TOKEN, SIPA)]: 42n, [balanceKey(TOKEN_B, SIPA)]: 7n },
      });

      await buildSyncer({
        publicClient: client as any,
        store,
        tokens: [TOKEN, TOKEN_B],
      }).runOnce();

      const sweeps = await store.listPendingSIPASweeps();
      expect(sweeps).toHaveLength(2);
      expect(sweeps.map(s => s.token.toString()).sort()).toEqual([TOKEN.toString(), TOKEN_B.toString()].sort());
    });
  });

  it('never checks the balance of a blocked SIPA', async () => {
    await withStore(async store => {
      await store.upsertKnownSIPA(knownSipaFixture(BLOCKED_SIPA, '5:0xtx:1'));
      await store.blockSIPA(BLOCKED_SIPA, 'non_compliant');
      const readContract = jest.fn(() => Promise.reject(new Error('balanceOf must not be called for a blocked SIPA')));
      const client = { ...fakeClient({ head: 10n }), readContract };

      await buildSyncer({
        publicClient: client as any,
        store,
      }).runOnce();

      await expect(store.listPendingSIPASweeps()).resolves.toHaveLength(0);
      expect(readContract).not.toHaveBeenCalled();
    });
  });

  it('does not watch a retired SIPA even with a nonzero balance', async () => {
    await withStore(async store => {
      await store.upsertKnownSIPA(KNOWN_SIPA);
      await store.retireKnownSIPA(SIPA);
      const client = fakeClient({ head: 10n, balances: { [balanceKey(TOKEN, SIPA)]: 42n } });

      await buildSyncer({
        publicClient: client as any,
        store,
      }).runOnce();

      await expect(store.listPendingSIPASweeps()).resolves.toHaveLength(0);
      expect(client.readContract).not.toHaveBeenCalled();
    });
  });

  it('matches transfer recipients via an indexed DB lookup, never loading every known SIPA into memory', async () => {
    await withStore(async store => {
      await store.upsertKnownSIPA(KNOWN_SIPA);
      await store.upsertL1Cursor({ ...cursorKey, blockNumber: 10n, blockHash: defaultHash(10n) });
      const sipa = SIPA.toString();
      const client = fakeClient({
        head: 12n,
        logs: [
          transfer(TOKEN, sipa, `0x${'ab'.repeat(32)}`, 0, 11n),
          transfer(TOKEN, OTHER.toString(), `0x${'cd'.repeat(32)}`, 1, 12n),
        ],
      });
      const listKnownSIPAs = jest.fn(() => {
        throw new Error('listKnownSIPAs must not be called by the transfer-matching path');
      });
      const spiedStore: StateStore = new Proxy(store, {
        get(target, prop, receiver) {
          if (prop === 'listKnownSIPAs') {
            return listKnownSIPAs;
          }
          return Reflect.get(target, prop, receiver);
        },
      });

      await buildSyncer({
        publicClient: client as any,
        store: spiedStore,
      }).runOnce();

      expect(listKnownSIPAs).not.toHaveBeenCalled();
      await expect(store.listPendingSIPASweeps()).resolves.toMatchObject([{ sipa: SIPA, token: TOKEN }]);
      await expect(store.listSIPASweepTriggers({ sipa: SIPA, token: TOKEN })).resolves.toMatchObject([
        { source: 'transfer', block: 11n, txHash: `0x${'ab'.repeat(32)}`, logIndex: 0 },
      ]);
      expect(client.getLogs.mock.calls[0][0].args).toBeUndefined();
      await expect(store.getL1Cursor(cursorKey)).resolves.toMatchObject({ blockNumber: 12n });
    });
  });

  it('blocks a known SIPA that a listed address deposits into, instead of queueing the sweep', async () => {
    await withStore(async store => {
      await store.upsertKnownSIPA(KNOWN_SIPA);
      await store.upsertL1Cursor({ ...cursorKey, blockNumber: 10n, blockHash: defaultHash(10n) });
      const sweepOutcome = jest.fn();
      const client = fakeClient({
        head: 12n,
        logs: [transfer(TOKEN, SIPA.toString(), `0x${'ab'.repeat(32)}`, 0, 11n, LISTED)],
      });

      await buildSyncer({
        publicClient: client as any,
        store,
        telemetry: { sweepOutcome } as unknown as RelayerTelemetry,
      }).runOnce();

      await expect(store.listBlockedSIPAs()).resolves.toEqual([SIPA]);
      await expect(store.listPendingSIPASweeps()).resolves.toHaveLength(0);
      expect(sweepOutcome).toHaveBeenCalledWith('blocked');
    });
  });

  // The funder gates only count transfers with value > 0, so a zero-value transfer forged from a listed
  // address must not brick the SIPA here either.
  it('ignores a zero-value transfer from a listed address instead of blocking the SIPA', async () => {
    await withStore(async store => {
      await store.upsertKnownSIPA(KNOWN_SIPA);
      await store.upsertL1Cursor({ ...cursorKey, blockNumber: 10n, blockHash: defaultHash(10n) });
      const client = fakeClient({
        head: 12n,
        logs: [transfer(TOKEN, SIPA.toString(), `0x${'ab'.repeat(32)}`, 0, 11n, LISTED, 0n)],
      });

      await buildSyncer({ publicClient: client as any, store }).runOnce();

      await expect(store.listBlockedSIPAs()).resolves.toHaveLength(0);
      await expect(store.listPendingSIPASweeps()).resolves.toHaveLength(0);
    });
  });

  it('drops a pending sweep when a later deposit into the same SIPA comes from a listed address', async () => {
    await withStore(async store => {
      await store.upsertKnownSIPA(KNOWN_SIPA);
      await store.upsertL1Cursor({ ...cursorKey, blockNumber: 10n, blockHash: defaultHash(10n) });
      const client = fakeClient({
        head: 12n,
        logs: [
          transfer(TOKEN, SIPA.toString(), `0x${'ab'.repeat(32)}`, 0, 11n),
          transfer(TOKEN, SIPA.toString(), `0x${'cd'.repeat(32)}`, 0, 12n, LISTED),
        ],
      });

      await buildSyncer({ publicClient: client as any, store }).runOnce();

      await expect(store.listBlockedSIPAs()).resolves.toEqual([SIPA]);
      await expect(store.listPendingSIPASweeps()).resolves.toHaveLength(0);
    });
  });

  it('matches transfers of every watched token from the single shared cursor', async () => {
    await withStore(async store => {
      await store.upsertKnownSIPA(KNOWN_SIPA);
      await store.upsertL1Cursor({ ...cursorKey, blockNumber: 10n, blockHash: defaultHash(10n) });
      const sipa = SIPA.toString();
      const client = fakeClient({
        head: 12n,
        logs: [
          transfer(TOKEN, sipa, `0x${'ab'.repeat(32)}`, 0, 11n),
          transfer(TOKEN_B, sipa, `0x${'cd'.repeat(32)}`, 1, 12n),
        ],
      });

      await buildSyncer({
        publicClient: client as any,
        store,
        tokens: [TOKEN, TOKEN_B],
      }).runOnce();

      const sweeps = await store.listPendingSIPASweeps();
      expect(sweeps).toHaveLength(2);
      expect(sweeps.map(s => s.token.toString()).sort()).toEqual([TOKEN.toString(), TOKEN_B.toString()].sort());
      await expect(store.getL1Cursor(cursorKey)).resolves.toMatchObject({ blockNumber: 12n });
    });
  });

  it('excludes a blocked SIPA from transfer matching even though it receives a transfer', async () => {
    await withStore(async store => {
      await store.upsertKnownSIPA(knownSipaFixture(BLOCKED_SIPA, '5:0xtx:2'));
      await store.blockSIPA(BLOCKED_SIPA, 'non_compliant');
      await store.upsertL1Cursor({ ...cursorKey, blockNumber: 10n, blockHash: defaultHash(10n) });
      const client = fakeClient({
        head: 11n,
        logs: [transfer(TOKEN, BLOCKED_SIPA.toString(), `0x${'ab'.repeat(32)}`, 0, 11n)],
      });

      await buildSyncer({
        publicClient: client as any,
        store,
      }).runOnce();

      await expect(store.listPendingSIPASweeps()).resolves.toHaveLength(0);
    });
  });

  it('excludes a retired SIPA from transfer matching even though it receives a transfer', async () => {
    await withStore(async store => {
      await store.upsertKnownSIPA(KNOWN_SIPA);
      await store.retireKnownSIPA(SIPA);
      await store.upsertL1Cursor({ ...cursorKey, blockNumber: 10n, blockHash: defaultHash(10n) });
      const client = fakeClient({
        head: 11n,
        logs: [transfer(TOKEN, SIPA.toString(), `0x${'ab'.repeat(32)}`, 0, 11n)],
      });

      await buildSyncer({
        publicClient: client as any,
        store,
      }).runOnce();

      await expect(store.listPendingSIPASweeps()).resolves.toHaveLength(0);
    });
  });

  it('wakes a backed-off target on a later forward transfer', async () => {
    await withStore(async store => {
      await store.upsertKnownSIPA(KNOWN_SIPA);
      await store.upsertPendingSIPASweep({ sipa: SIPA, token: TOKEN });
      await store.updatePendingSIPASweepRetry(
        { sipa: SIPA, token: TOKEN },
        { nextCheckAt: new Date('2026-06-16T00:05:00.000Z'), lastReason: 'unprofitable' },
      );
      await store.upsertL1Cursor({ ...cursorKey, blockNumber: 10n, blockHash: defaultHash(10n) });

      const sipa = SIPA.toString();
      await buildSyncer({
        publicClient: fakeClient({ head: 11n, logs: [transfer(TOKEN, sipa, `0x${'ab'.repeat(32)}`, 0, 11n)] }) as any,
        store,
      }).runOnce();

      await expect(store.getPendingSIPASweep({ sipa: SIPA, token: TOKEN })).resolves.toMatchObject({
        nextCheckAt: undefined,
        lastReason: undefined,
      });
      await expect(store.listSIPASweepTriggers({ sipa: SIPA, token: TOKEN })).resolves.toMatchObject([
        { source: 'transfer', block: 11n, txHash: `0x${'ab'.repeat(32)}`, logIndex: 0 },
      ]);
    });
  });

  it('leaves the transfer cursor untouched on a mid-scan failure, retrying the whole range on the next poll', async () => {
    await withStore(async store => {
      await store.upsertKnownSIPA(KNOWN_SIPA);
      await store.upsertL1Cursor({ ...cursorKey, blockNumber: 10n, blockHash: defaultHash(10n) });

      let failNextScan = true;
      const client = fakeClient({
        head: 12n,
        onScan: ({ fromBlock }) => {
          if (fromBlock === 11n && failNextScan) {
            failNextScan = false;
            throw new Error('backend down');
          }
        },
      });
      const syncer = buildSyncer({
        publicClient: client as any,
        store,
        logWindow: 1n,
      });

      await expect(syncer.runOnce()).rejects.toThrow('backend down');
      await expect(store.getL1Cursor(cursorKey)).resolves.toMatchObject({ blockNumber: 10n });

      await syncer.runOnce();
      await expect(store.getL1Cursor(cursorKey)).resolves.toMatchObject({ blockNumber: 12n });
    });
  });

  it('checks a SIPA once and does not recheck it across a restart until the revalidation interval elapses', async () => {
    await withStore(async store => {
      await store.upsertKnownSIPA(KNOWN_SIPA);
      const client1 = fakeClient({ head: 10n, balances: { [balanceKey(TOKEN, SIPA)]: 42n } });
      await buildSyncer({
        publicClient: client1 as any,
        store,
      }).runOnce();
      await expect(store.listSIPASweepTriggers({ sipa: SIPA, token: TOKEN })).resolves.toHaveLength(1);

      // A brand-new instance simulates a process restart; unlike a process-local flag, the durable checked state on
      // the SIPA row survives it. `readContract` throws if the (fresh) instance calls `balanceOf` again regardless.
      const readContract = jest.fn(() => Promise.reject(new Error('balanceOf must not be called again so soon')));
      const client2 = { ...fakeClient({ head: 11n }), readContract };
      await buildSyncer({
        publicClient: client2 as any,
        store,
      }).runOnce();

      expect(readContract).not.toHaveBeenCalled();
      await expect(store.listSIPASweepTriggers({ sipa: SIPA, token: TOKEN })).resolves.toHaveLength(1);
    });
  });

  it('periodically revalidates a SIPA balance once the revalidation interval elapses', async () => {
    await withStore(async store => {
      await store.upsertKnownSIPA(KNOWN_SIPA);
      await store.markSIPABalanceChecked(SIPA, new Date(Date.now() - 2 * 60_000));
      const client = fakeClient({ head: 10n, balances: { [balanceKey(TOKEN, SIPA)]: 7n } });

      await buildSyncer({
        publicClient: client as any,
        store,
        fullRevalidationIntervalMs: 60_000,
      }).runOnce();

      await expect(store.listSIPASweepTriggers({ sipa: SIPA, token: TOKEN })).resolves.toMatchObject([
        { source: 'balance', balance: 7n },
      ]);
    });
  });

  it('caps balance checks per poll so a large known-SIPA set is spread across polls', async () => {
    await withStore(async store => {
      await store.upsertKnownSIPA(KNOWN_SIPA);
      await store.upsertKnownSIPA(knownSipaFixture(OTHER, '5:0xtx:3'));
      const client = fakeClient({ head: 10n });

      await buildSyncer({
        publicClient: client as any,
        store,
        maxBalanceChecksPerPoll: 1,
      }).runOnce();

      expect(client.readContract).toHaveBeenCalledTimes(1);
    });
  });

  it('drops orphaned transfer triggers from a rewound reorg range', async () => {
    await withStore(async store => {
      await store.upsertKnownSIPA(KNOWN_SIPA);
      await store.upsertL1Cursor({ ...cursorKey, blockNumber: 20n, blockHash: defaultHash(20n) });
      await store.recordSIPASweepTrigger({
        triggerId: 'transfer:1:0x10:0',
        sipa: SIPA,
        token: TOKEN,
        source: 'transfer',
        chainId: 1n,
        block: 10n,
      });
      await store.recordSIPASweepTrigger({
        triggerId: 'transfer:1:0x18:0',
        sipa: SIPA,
        token: TOKEN,
        source: 'transfer',
        chainId: 1n,
        block: 18n,
      });

      // Block 20's actual hash no longer matches what the cursor recorded — i.e. the chain reorged past it.
      const forkHeight = 18n;
      const hashAt = (n: bigint): Hex =>
        n >= forkHeight ? (`0xff${n.toString(16).padStart(62, '0')}` as Hex) : defaultHash(n);
      const client = fakeClient({ head: 25n, hashAt });

      await buildSyncer({
        publicClient: client as any,
        store,
        maxReorgDepth: 5n,
      }).runOnce();

      const remaining = await store.listSIPASweepTriggers({ sipa: SIPA, token: TOKEN });
      expect(remaining.map(t => t.triggerId)).toEqual(['transfer:1:0x10:0']);
    });
  });
});

async function withStore(fn: (store: StateStore) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'oxide-relayer-deposit-sync-'));
  const store = await openSqliteStateStore(path.join(dir, 'state.sqlite3'), TEST_RELAYER_DEPLOYMENT);
  try {
    await fn(store);
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
}
