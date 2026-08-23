import { AztecAddress } from '@aztec/aztec.js/addresses';
import { Buffer32 } from '@aztec/foundation/buffer';
import { EthAddress } from '@aztec/foundation/eth-address';

import { describe, expect, it } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { openSqliteStateStore } from './sqlite_store.js';
import { TEST_RELAYER_DEPLOYMENT } from './test_fixtures.js';
import type { KnownSIPA, PendingSIPASweep, RelayerDeployment, StateStore } from './types.js';
import { LogCursorSources } from './types.js';

const PORTAL_ADDRESS = '0x0000000000000000000000000000000000000001';
const SIPA_BROADCASTER = AztecAddress.fromStringUnsafe(`0x${'22'.repeat(32)}`);
const OTHER_BROADCASTER = AztecAddress.fromStringUnsafe(`0x${'11'.repeat(32)}`);
const DEPOSIT_POOL = EthAddress.fromString('0x0000000000000000000000000000000000000007');
const DEPOSIT_FEE_STORE = EthAddress.fromString('0x0000000000000000000000000000000000000008');
const SIPA = EthAddress.fromString('0x0000000000000000000000000000000000000009');
const SIPA_ALT = EthAddress.fromString('0x0000000000000000000000000000000000000013');
const SIPA_BLOCKED = EthAddress.fromString('0x0000000000000000000000000000000000000014');
const TOKEN = EthAddress.fromString('0x000000000000000000000000000000000000000a');
const DEPOSIT_POOL_ALT = EthAddress.fromString('0x0000000000000000000000000000000000000011');
const DEPOSIT_FEE_STORE_ALT = EthAddress.fromString('0x0000000000000000000000000000000000000012');
const TOKEN_ALT = EthAddress.fromString('0x000000000000000000000000000000000000000b');

const KNOWN_SIPA: KnownSIPA = {
  registry: EthAddress.fromString('0x0000000000000000000000000000000000000004'),
  sipaBroadcaster: SIPA_BROADCASTER,
  l2LogId: '12:3:0',
  resolver: EthAddress.fromString('0x0000000000000000000000000000000000000005'),
  recipientCommitment: Buffer32.fromString(`0x${'ab'.repeat(32)}`),
  recoveryAddress: EthAddress.fromString('0x0000000000000000000000000000000000000006'),
  rollupVersion: 4n,
  depositPool: DEPOSIT_POOL,
  depositFeeStore: DEPOSIT_FEE_STORE,
  resweepable: true,
  sipa: SIPA,
};

const PENDING_SWEEP: PendingSIPASweep = {
  sipa: SIPA,
  token: TOKEN,
};

const SWEEP_TARGET = { sipa: PENDING_SWEEP.sipa, token: PENDING_SWEEP.token };

describe('SqliteStateStore', () => {
  it('ties the database to one relayer deployment', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'oxide-relayer-state-'));
    const dbPath = path.join(dir, 'state.sqlite3');
    const coreDeployment: RelayerDeployment = {
      chainId: TEST_RELAYER_DEPLOYMENT.chainId,
      portal: TEST_RELAYER_DEPLOYMENT.portal,
      l2Token: TEST_RELAYER_DEPLOYMENT.l2Token,
      rollupVersion: TEST_RELAYER_DEPLOYMENT.rollupVersion,
    };

    try {
      const coreStore = await openSqliteStateStore(dbPath, coreDeployment);
      await coreStore.close();

      const fullStore = await openSqliteStateStore(dbPath, TEST_RELAYER_DEPLOYMENT);
      await fullStore.close();

      await expect(openSqliteStateStore(dbPath, TEST_RELAYER_DEPLOYMENT)).resolves.toBeDefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('rejects a different relayer deployment', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'oxide-relayer-state-'));
    const dbPath = path.join(dir, 'state.sqlite3');

    try {
      const store = await openSqliteStateStore(dbPath, TEST_RELAYER_DEPLOYMENT);
      await store.close();

      await expect(
        openSqliteStateStore(dbPath, {
          ...TEST_RELAYER_DEPLOYMENT,
          registry: '0x0000000000000000000000000000000000000011',
        }),
      ).rejects.toThrow(/state database deployment mismatch for registry/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('advances an L2 cursor only forward', async () => {
    await withStore(async store => {
      const key = {
        source: LogCursorSources.sipaBroadcaster,
        networkName: 'testnet',
        address: KNOWN_SIPA.sipaBroadcaster,
      };
      await store.upsertL2Cursor({ ...key, blockNumber: 10n });
      await store.upsertL2Cursor({ ...key, blockNumber: 9n });
      await expect(store.getL2Cursor(key)).resolves.toMatchObject({ blockNumber: 10n });

      await store.upsertL2Cursor({ ...key, blockNumber: 11n });
      await expect(store.getL2Cursor(key)).resolves.toMatchObject({ blockNumber: 11n });
    });
  });

  it('bumps lastPolledAt on every poll but advances updatedAt only when the block moves', async () => {
    await withStore(async store => {
      const key = {
        source: LogCursorSources.l1TransferDiscovery,
        networkName: 'sepolia',
        address: EthAddress.fromString(PORTAL_ADDRESS),
      };
      const firstPoll = new Date('2026-06-16T00:00:00.000Z');
      const idlePoll = new Date('2026-06-16T00:05:00.000Z');
      const advancePoll = new Date('2026-06-16T00:10:00.000Z');

      await store.upsertL1Cursor({ ...key, blockNumber: 100n, lastPolledAt: firstPoll });
      await store.upsertL1Cursor({ ...key, blockNumber: 100n, lastPolledAt: idlePoll });

      const afterIdle = await store.getL1Cursor(key);
      expect(afterIdle?.updatedAt).toEqual(firstPoll);
      expect(afterIdle?.lastPolledAt).toEqual(idlePoll);

      await store.upsertL1Cursor({ ...key, blockNumber: 101n, lastPolledAt: advancePoll });

      const afterAdvance = await store.getL1Cursor(key);
      expect(afterAdvance?.blockNumber).toBe(101n);
      expect(afterAdvance?.updatedAt).toEqual(advancePoll);
      expect(afterAdvance?.lastPolledAt).toEqual(advancePoll);
    });
  });

  it('round-trips an L1 cursor with a domain-typed address', async () => {
    await withStore(async store => {
      const address = EthAddress.fromString(PORTAL_ADDRESS);
      const l1Key = { source: LogCursorSources.l1TransferDiscovery, networkName: 'sepolia', address };
      await store.upsertL1Cursor({ ...l1Key, blockNumber: 42n });

      const cursor = await store.getL1Cursor(l1Key);
      expect(cursor?.blockNumber).toBe(42n);
      expect(cursor?.address).toBeInstanceOf(EthAddress);
      expect(cursor?.address.equals(address)).toBe(true);
    });
  });

  it('upserts known SIPAs as durable resolution metadata', async () => {
    await withStore(async store => {
      await store.upsertKnownSIPA(KNOWN_SIPA);
      await store.upsertKnownSIPA({
        ...KNOWN_SIPA,
        resolver: undefined,
        depositPool: DEPOSIT_POOL_ALT,
        depositFeeStore: DEPOSIT_FEE_STORE_ALT,
        resweepable: false,
      });

      await expect(store.getKnownSIPA(KNOWN_SIPA.sipa)).resolves.toMatchObject({
        sipa: KNOWN_SIPA.sipa,
        depositPool: DEPOSIT_POOL_ALT,
        depositFeeStore: DEPOSIT_FEE_STORE_ALT,
        resolver: undefined,
        resweepable: false,
      });
      await expect(store.listKnownSIPAs()).resolves.toHaveLength(1);
    });
  });

  it('round-trips a registration SIPA commitment and its sweep payload', async () => {
    await withStore(async store => {
      const registration = Buffer32.fromString(`0x${'cd'.repeat(32)}`);
      const registrationPayload = Buffer.from('deadbeef00c0ffee', 'hex');
      await store.upsertKnownSIPA({ ...KNOWN_SIPA, registration, registrationPayload });

      const known = await store.getKnownSIPA(KNOWN_SIPA.sipa);
      expect(known?.registration?.toString()).toBe(registration.toString());
      expect(known?.registrationPayload?.equals(registrationPayload)).toBe(true);
    });
  });

  it('leaves a plain deposit SIPA without registration fields', async () => {
    await withStore(async store => {
      await store.upsertKnownSIPA(KNOWN_SIPA);
      const known = await store.getKnownSIPA(KNOWN_SIPA.sipa);
      expect(known?.registration).toBeUndefined();
      expect(known?.registrationPayload).toBeUndefined();
    });
  });

  it('recognises a known broadcast by block and tx, ignoring the log index', async () => {
    await withStore(async store => {
      // Index 0 may be skipped (e.g. out of scope), so only a higher index persists; the guard keys on the
      // `${block}:${tx}:` prefix, not an exact log id.
      await store.upsertKnownSIPA({ ...KNOWN_SIPA, l2LogId: '12:3:2' });
      await expect(store.hasKnownSIPAsForL2Tx(SIPA_BROADCASTER, 12n, '3')).resolves.toBe(true);
      // A different broadcaster, block, or tx is a different broadcast.
      await expect(store.hasKnownSIPAsForL2Tx(OTHER_BROADCASTER, 12n, '3')).resolves.toBe(false);
      await expect(store.hasKnownSIPAsForL2Tx(SIPA_BROADCASTER, 13n, '3')).resolves.toBe(false);
      await expect(store.hasKnownSIPAsForL2Tx(SIPA_BROADCASTER, 12n, '4')).resolves.toBe(false);
    });
  });

  it('does not match a broadcast whose tx id merely extends the queried one', async () => {
    await withStore(async store => {
      // Stored id is block 12 / tx `34`; a naive prefix match would answer a query for tx `3`. The half-open
      // range stops at the trailing-':' successor, so it does not.
      await store.upsertKnownSIPA({ ...KNOWN_SIPA, l2LogId: '12:34:0' });
      await expect(store.hasKnownSIPAsForL2Tx(SIPA_BROADCASTER, 12n, '3')).resolves.toBe(false);
      await expect(store.hasKnownSIPAsForL2Tx(SIPA_BROADCASTER, 12n, '34')).resolves.toBe(true);
    });
  });

  it('retires a known SIPA: marks it, deletes its pending sweeps, and rejects new ones', async () => {
    await withStore(async store => {
      await store.upsertKnownSIPA(KNOWN_SIPA);
      await store.upsertPendingSIPASweep(PENDING_SWEEP);

      await expect(store.retireKnownSIPA(KNOWN_SIPA.sipa)).resolves.toBe(true);
      const retired = await store.getKnownSIPA(KNOWN_SIPA.sipa);
      expect(retired?.retiredAt).toBeDefined();
      await expect(store.getPendingSIPASweep(SWEEP_TARGET)).resolves.toBeUndefined();
      await expect(store.retireKnownSIPA(KNOWN_SIPA.sipa)).resolves.toBe(false);

      // A broadcast-log rescan re-upserts the row; the mark must survive. New sweep targets stay rejected.
      await store.upsertKnownSIPA(KNOWN_SIPA);
      await expect(store.getKnownSIPA(KNOWN_SIPA.sipa)).resolves.toMatchObject({ retiredAt: retired!.retiredAt });
      await store.upsertPendingSIPASweep(PENDING_SWEEP);
      await expect(store.getPendingSIPASweep(SWEEP_TARGET)).resolves.toBeUndefined();
    });
  });

  it('keeps one pending row per target and preserves backoff on balance bootstrap', async () => {
    await withStore(async store => {
      await store.upsertKnownSIPA(KNOWN_SIPA);
      await store.upsertPendingSIPASweep(PENDING_SWEEP);
      await store.updatePendingSIPASweepRetry(SWEEP_TARGET, {
        nextCheckAt: new Date('2026-06-16T00:05:00.000Z'),
        lastReason: 'unprofitable',
      });

      // Re-observing the same target from a balance bootstrap must not wipe the backoff.
      await store.upsertPendingSIPASweep(PENDING_SWEEP);
      await expect(store.getPendingSIPASweep(SWEEP_TARGET)).resolves.toMatchObject({
        sipa: KNOWN_SIPA.sipa,
        token: PENDING_SWEEP.token,
        lastReason: 'unprofitable',
        nextCheckAt: new Date('2026-06-16T00:05:00.000Z'),
      });

      await expect(store.listPendingSIPASweeps()).resolves.toHaveLength(1);
    });
  });

  it('wakes a backed-off target on a later transfer trigger', async () => {
    await withStore(async store => {
      await store.upsertKnownSIPA(KNOWN_SIPA);
      await store.upsertPendingSIPASweep(PENDING_SWEEP);
      await store.updatePendingSIPASweepRetry(SWEEP_TARGET, {
        nextCheckAt: new Date('2026-06-16T00:05:00.000Z'),
        lastReason: 'unprofitable',
      });

      await store.upsertPendingSIPASweep(PENDING_SWEEP, { wake: true });
      await expect(store.getPendingSIPASweep(SWEEP_TARGET)).resolves.toMatchObject({
        lastReason: undefined,
        nextCheckAt: undefined,
      });
    });
  });

  it('lists due pending targets and deletes target rows without deleting trigger history', async () => {
    await withStore(async store => {
      await store.upsertKnownSIPA(KNOWN_SIPA);
      await store.upsertPendingSIPASweep(PENDING_SWEEP);
      const otherToken = {
        ...PENDING_SWEEP,
        token: TOKEN_ALT,
      };
      await store.upsertPendingSIPASweep(otherToken);
      await store.recordSIPASweepTrigger({
        triggerId: 'balance:1:token:sipa',
        sipa: PENDING_SWEEP.sipa,
        token: PENDING_SWEEP.token,
        source: 'balance',
        chainId: 1n,
        balance: 100n,
      });
      await store.recordSIPASweepTrigger({
        triggerId: 'balance:1:token:sipa',
        sipa: PENDING_SWEEP.sipa,
        token: PENDING_SWEEP.token,
        source: 'balance',
        chainId: 1n,
        balance: 100n,
      });

      // Back the token-a target off into the future; token-b stays immediately due.
      await store.updatePendingSIPASweepRetry(SWEEP_TARGET, {
        nextCheckAt: new Date('2026-06-16T01:00:00.000Z'),
        lastReason: 'unprofitable',
      });

      await expect(store.listPendingSIPASweeps({ dueAt: new Date('2026-06-16T00:30:00.000Z') })).resolves.toMatchObject(
        [{ token: otherToken.token, nextCheckAt: undefined }],
      );

      await expect(store.listSIPASweepTriggers(SWEEP_TARGET)).resolves.toHaveLength(1);
      await expect(store.deletePendingSIPASweepsForTarget(SWEEP_TARGET)).resolves.toBe(true);
      await expect(store.getPendingSIPASweep(SWEEP_TARGET)).resolves.toBeUndefined();
      await expect(store.listSIPASweepTriggers(SWEEP_TARGET)).resolves.toHaveLength(1);
    });
  });

  it('blocks a SIPA and lists it, idempotently', async () => {
    await withStore(async store => {
      await expect(store.listBlockedSIPAs()).resolves.toHaveLength(0);

      await store.blockSIPA(SIPA, 'non_compliant');
      await store.blockSIPA(SIPA, 'non_compliant'); // second call is a no-op, not an error

      const blocked = await store.listBlockedSIPAs();
      expect(blocked.map(a => a.toString())).toEqual([SIPA.toString()]);
    });
  });

  it('never creates or wakes a pending sweep for a blocked SIPA', async () => {
    await withStore(async store => {
      await store.upsertKnownSIPA(KNOWN_SIPA);
      await store.blockSIPA(SIPA, 'non_compliant');

      // Both a fresh insert and a wake-up upsert must no-op for a blocked SIPA, regardless of caller.
      await store.upsertPendingSIPASweep({ sipa: SIPA, token: TOKEN });
      await store.upsertPendingSIPASweep({ sipa: SIPA, token: TOKEN }, { wake: true });

      await expect(store.listPendingSIPASweeps()).resolves.toHaveLength(0);
    });
  });

  it('round-trips a reorg-aware L1 cursor with a block hash and allows it to rewind', async () => {
    await withStore(async store => {
      const address = EthAddress.fromString(PORTAL_ADDRESS);
      const key = { source: LogCursorSources.l1TransferDiscovery, networkName: 'sepolia', address };
      await store.upsertL1Cursor({ ...key, blockNumber: 100n, blockHash: `0x${'aa'.repeat(32)}` });

      await expect(store.getL1Cursor(key)).resolves.toMatchObject({
        blockNumber: 100n,
        blockHash: `0x${'aa'.repeat(32)}`,
      });

      // A reorg-aware cursor can move backwards, unlike a monotonic-only cursor.
      await store.upsertL1Cursor({ ...key, blockNumber: 90n, blockHash: `0x${'bb'.repeat(32)}` });
      await expect(store.getL1Cursor(key)).resolves.toMatchObject({
        blockNumber: 90n,
        blockHash: `0x${'bb'.repeat(32)}`,
      });
    });
  });

  it('finds known unblocked SIPAs among a batch of recipients, chunking large batches', async () => {
    await withStore(async store => {
      await store.upsertKnownSIPA(KNOWN_SIPA);
      await store.upsertKnownSIPA({ ...KNOWN_SIPA, sipa: SIPA_ALT, l2LogId: '12:4:0' });
      await store.blockSIPA(SIPA_ALT, 'non_compliant');

      const strangers = Array.from({ length: 501 }, (_, i) =>
        EthAddress.fromString(`0x${(i + 100).toString(16).padStart(40, '0')}`),
      );

      const matched = await store.findKnownUnblockedSIPAs([SIPA, SIPA_ALT, ...strangers]);

      expect(matched.map(a => a.toString())).toEqual([SIPA.toString()]);
    });
  });

  it('lists SIPAs due for a balance check: never-checked first, then oldest-checked, excluding blocked', async () => {
    await withStore(async store => {
      await store.upsertKnownSIPA(KNOWN_SIPA);
      await store.upsertKnownSIPA({ ...KNOWN_SIPA, sipa: SIPA_ALT, l2LogId: '12:4:0' });
      await store.upsertKnownSIPA({ ...KNOWN_SIPA, sipa: SIPA_BLOCKED, l2LogId: '12:5:0' });
      await store.blockSIPA(SIPA_BLOCKED, 'non_compliant');
      await store.markSIPABalanceChecked(SIPA_ALT, new Date('2026-06-15T00:00:00.000Z'));

      const before = new Date('2026-06-16T00:00:00.000Z');
      await expect(store.listSIPAsDueForBalanceCheck(before, 10)).resolves.toEqual([SIPA, SIPA_ALT]);

      // Recently checked drops out of the due list until it's stale again.
      await store.markSIPABalanceChecked(SIPA, new Date());
      await expect(store.listSIPAsDueForBalanceCheck(before, 10)).resolves.toEqual([SIPA_ALT]);
    });
  });

  it('respects the limit passed to listSIPAsDueForBalanceCheck', async () => {
    await withStore(async store => {
      await store.upsertKnownSIPA(KNOWN_SIPA);
      await store.upsertKnownSIPA({ ...KNOWN_SIPA, sipa: SIPA_ALT, l2LogId: '12:4:0' });

      await expect(store.listSIPAsDueForBalanceCheck(new Date(), 1)).resolves.toHaveLength(1);
    });
  });

  it('deletes sipa_sweep_triggers at or above a rewound block, keeping earlier and unblocked ones', async () => {
    await withStore(async store => {
      await store.upsertKnownSIPA(KNOWN_SIPA);
      await store.recordSIPASweepTrigger({
        triggerId: 'transfer:1:0xaa:0',
        sipa: SIPA,
        token: TOKEN,
        source: 'transfer',
        chainId: 1n,
        block: 10n,
      });
      await store.recordSIPASweepTrigger({
        triggerId: 'transfer:1:0xbb:0',
        sipa: SIPA,
        token: TOKEN,
        source: 'transfer',
        chainId: 1n,
        block: 20n,
      });
      await store.recordSIPASweepTrigger({
        triggerId: 'balance:1:token:sipa',
        sipa: SIPA,
        token: TOKEN,
        source: 'balance',
        chainId: 1n,
        balance: 100n,
      });

      await expect(store.deleteSIPASweepTriggersFromBlock(20n)).resolves.toBe(1);

      const remaining = await store.listSIPASweepTriggers(SWEEP_TARGET);
      expect(remaining.map(t => t.triggerId)).toEqual(
        expect.arrayContaining(['transfer:1:0xaa:0', 'balance:1:token:sipa']),
      );
      expect(remaining).toHaveLength(2);
    });
  });

  it('blocking a SIPA clears its existing pending sweeps across all tokens', async () => {
    await withStore(async store => {
      await store.upsertKnownSIPA(KNOWN_SIPA);
      await store.upsertPendingSIPASweep({ sipa: SIPA, token: TOKEN });
      await store.upsertPendingSIPASweep({ sipa: SIPA, token: TOKEN_ALT });
      await expect(store.listPendingSIPASweeps()).resolves.toHaveLength(2);

      await store.blockSIPA(SIPA, 'non_compliant');

      await expect(store.listPendingSIPASweeps()).resolves.toHaveLength(0);
      expect((await store.listBlockedSIPAs()).map(a => a.toString())).toEqual([SIPA.toString()]);
    });
  });
});

async function withStore(fn: (store: StateStore) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'oxide-relayer-state-'));
  const store = await openSqliteStateStore(path.join(dir, 'state.sqlite3'), TEST_RELAYER_DEPLOYMENT);
  try {
    await fn(store);
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
}
