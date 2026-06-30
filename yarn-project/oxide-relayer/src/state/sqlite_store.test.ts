import { AztecAddress } from '@aztec/aztec.js/addresses';
import { Buffer32 } from '@aztec/foundation/buffer';
import { EthAddress } from '@aztec/foundation/eth-address';

import { describe, expect, it } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { openSqliteStateStore } from './sqlite_store.js';
import { TEST_RELAYER_DEPLOYMENT } from './test_fixtures.js';
import type { KnownSIPA, PendingSIPASweep, RelayerDeployment, StateStore, WithdrawalJob } from './types.js';
import { LogCursorSources } from './types.js';

const WITHDRAWAL_JOB: WithdrawalJob = {
  id: '1:0xwithdrawal:0',
  withdrawalTxHash: `0x${'12'.repeat(32)}`,
  withdrawalIndex: 0,
  portal: '0x0000000000000000000000000000000000000001',
  pool: '0x0000000000000000000000000000000000000002',
  recipient: '0x0000000000000000000000000000000000000003',
  amount: 100n,
  processorTip: 10n,
  proverTip: 1n,
  epochNumber: 2n,
  checkpointNumber: 3n,
  messageLeafIndex: 4n,
  operationSelector: 'withdraw',
  processData: '0x',
  expectedReward: 10n,
  status: 'queued',
};

const SIPA_BROADCASTER = AztecAddress.fromString(`0x${'22'.repeat(32)}`);
const DEPOSIT_POOL = EthAddress.fromString('0x0000000000000000000000000000000000000007');
const DEPOSIT_FEE_STORE = EthAddress.fromString('0x0000000000000000000000000000000000000008');
const DEPOSIT_ADDRESS = EthAddress.fromString('0x0000000000000000000000000000000000000009');
const TOKEN = EthAddress.fromString('0x000000000000000000000000000000000000000a');
const DEPOSIT_POOL_ALT = EthAddress.fromString('0x0000000000000000000000000000000000000011');
const DEPOSIT_FEE_STORE_ALT = EthAddress.fromString('0x0000000000000000000000000000000000000012');
const TOKEN_ALT = EthAddress.fromString('0x000000000000000000000000000000000000000b');

const KNOWN_SIPA: KnownSIPA = {
  registry: EthAddress.fromString('0x0000000000000000000000000000000000000004'),
  sipaBroadcaster: SIPA_BROADCASTER,
  l2LogId: '12:3:0',
  resolver: EthAddress.fromString('0x0000000000000000000000000000000000000005'),
  recipientHash: Buffer32.fromString(`0x${'ab'.repeat(32)}`),
  recoveryAddress: EthAddress.fromString('0x0000000000000000000000000000000000000006'),
  rollupVersion: 4n,
  depositPool: DEPOSIT_POOL,
  depositFeeStore: DEPOSIT_FEE_STORE,
  depositAddress: DEPOSIT_ADDRESS,
};

const PENDING_SWEEP: PendingSIPASweep = {
  depositAddress: DEPOSIT_ADDRESS,
  token: TOKEN,
};

const SWEEP_TARGET = { depositAddress: PENDING_SWEEP.depositAddress, token: PENDING_SWEEP.token };

// Deposit tx attempts key on the sweep target (chainId:depositAddress:token), not an individual transfer row.
const DEPOSIT_SWEEP_JOB_ID = `1:${DEPOSIT_ADDRESS.toString()}:${TOKEN.toString()}`;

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

  it('advances logOffset together with the block, never on a stale write', async () => {
    await withStore(async store => {
      const key = {
        source: LogCursorSources.sipaBroadcaster,
        networkName: 'testnet',
        address: KNOWN_SIPA.sipaBroadcaster,
      };
      await store.upsertL2Cursor({ ...key, blockNumber: 10n, logOffset: 3n });
      await expect(store.getL2Cursor(key)).resolves.toMatchObject({ blockNumber: 10n, logOffset: 3n });

      // Stale block: neither the block nor the offset moves.
      await store.upsertL2Cursor({ ...key, blockNumber: 9n, logOffset: 99n });
      await expect(store.getL2Cursor(key)).resolves.toMatchObject({ blockNumber: 10n, logOffset: 3n });

      await store.upsertL2Cursor({ ...key, blockNumber: 12n, logOffset: 5n });
      await expect(store.getL2Cursor(key)).resolves.toMatchObject({ blockNumber: 12n, logOffset: 5n });
    });
  });

  it('bumps lastPolledAt on every poll but advances updatedAt only when the block moves', async () => {
    await withStore(async store => {
      const key = {
        source: LogCursorSources.l1TransferDiscovery,
        networkName: 'sepolia',
        address: EthAddress.fromString(WITHDRAWAL_JOB.portal),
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
      const address = EthAddress.fromString(WITHDRAWAL_JOB.portal);
      const l1Key = { source: LogCursorSources.l1TransferDiscovery, networkName: 'sepolia', address };
      await store.upsertL1Cursor({ ...l1Key, blockNumber: 42n });

      const cursor = await store.getL1Cursor(l1Key);
      expect(cursor?.blockNumber).toBe(42n);
      expect(cursor?.address).toBeInstanceOf(EthAddress);
      expect(cursor?.address.equals(address)).toBe(true);
    });
  });

  it('upserts withdrawal jobs without resetting submitted work to queued', async () => {
    await withStore(async store => {
      await store.upsertWithdrawalJob(WITHDRAWAL_JOB);
      await store.updateWithdrawalJobStatus(WITHDRAWAL_JOB.id, 'submitted');
      await store.upsertWithdrawalJob({ ...WITHDRAWAL_JOB, expectedReward: 12n, status: 'queued' });

      await expect(store.getWithdrawalJob(WITHDRAWAL_JOB.id)).resolves.toMatchObject({
        expectedReward: 12n,
        status: 'submitted',
      });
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
      });

      await expect(store.getKnownSIPA(KNOWN_SIPA.depositAddress)).resolves.toMatchObject({
        depositAddress: KNOWN_SIPA.depositAddress,
        depositPool: DEPOSIT_POOL_ALT,
        depositFeeStore: DEPOSIT_FEE_STORE_ALT,
        resolver: undefined,
      });
      await expect(store.listKnownSIPAs()).resolves.toHaveLength(1);
    });
  });

  it('claims only unleased or expired withdrawal work', async () => {
    await withStore(async store => {
      const now = new Date('2026-06-16T00:00:00.000Z');
      await store.upsertWithdrawalJob(WITHDRAWAL_JOB);

      await expect(store.claimNextWithdrawalJob('worker-a', 1_000, now)).resolves.toMatchObject({
        id: WITHDRAWAL_JOB.id,
        leasedBy: 'worker-a',
      });
      await expect(store.claimNextWithdrawalJob('worker-b', 1_000, now)).resolves.toBeUndefined();
      await expect(
        store.claimNextWithdrawalJob('worker-b', 1_000, new Date(now.getTime() + 1_001)),
      ).resolves.toMatchObject({ id: WITHDRAWAL_JOB.id, leasedBy: 'worker-b' });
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
        depositAddress: KNOWN_SIPA.depositAddress,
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
        depositAddress: PENDING_SWEEP.depositAddress,
        token: PENDING_SWEEP.token,
        source: 'balance',
        chainId: 1n,
        balance: 100n,
      });
      await store.recordSIPASweepTrigger({
        triggerId: 'balance:1:token:sipa',
        depositAddress: PENDING_SWEEP.depositAddress,
        token: PENDING_SWEEP.token,
        source: 'balance',
        chainId: 1n,
        balance: 100n,
      });

      // Back the token-a target off into the future; token-b stays immediately due.
      await store.updatePendingSIPASweepRetry(SWEEP_TARGET, {
        nextCheckAt: new Date('2026-06-16T01:00:00.000Z'),
        lastReason: 'gas_too_high',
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

  it('upserts tx attempts idempotently per job kind', async () => {
    await withStore(async store => {
      await store.upsertWithdrawalJob(WITHDRAWAL_JOB);
      await store.upsertKnownSIPA(KNOWN_SIPA);
      await store.upsertPendingSIPASweep(PENDING_SWEEP);
      const submittedAt = new Date('2026-06-16T00:00:00.000Z');
      await store.upsertTxAttempt({
        jobKind: 'withdrawal',
        jobId: WITHDRAWAL_JOB.id,
        txHash: `0x${'34'.repeat(32)}`,
        nonce: 7,
        maxFeePerGas: 100n,
        maxPriorityFeePerGas: 2n,
        submittedAt,
        status: 'pending',
      });
      await store.upsertTxAttempt({
        jobKind: 'withdrawal',
        jobId: WITHDRAWAL_JOB.id,
        txHash: `0x${'34'.repeat(32)}`,
        nonce: 7,
        maxFeePerGas: 101n,
        maxPriorityFeePerGas: 3n,
        submittedAt,
        status: 'confirmed',
      });
      await store.upsertTxAttempt({
        jobKind: 'deposit',
        jobId: DEPOSIT_SWEEP_JOB_ID,
        txHash: `0x${'34'.repeat(32)}`,
        nonce: 8,
        maxFeePerGas: 90n,
        maxPriorityFeePerGas: 1n,
        submittedAt,
        status: 'pending',
      });

      await expect(store.listTxAttempts({ jobKind: 'withdrawal', jobId: WITHDRAWAL_JOB.id })).resolves.toMatchObject([
        { jobKind: 'withdrawal', jobId: WITHDRAWAL_JOB.id, nonce: 7, maxFeePerGas: 101n, status: 'confirmed' },
      ]);
      await expect(store.listTxAttempts({ jobKind: 'deposit', jobId: DEPOSIT_SWEEP_JOB_ID })).resolves.toMatchObject([
        { jobKind: 'deposit', jobId: DEPOSIT_SWEEP_JOB_ID, nonce: 8, maxFeePerGas: 90n, status: 'pending' },
      ]);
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
