import { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Buffer32 } from '@aztec/foundation/buffer';
import { ManualDateProvider } from '@aztec/foundation/timer';

import { describe, expect, it, jest } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { DepositSubmissionConfig } from '../cli/config.js';
import { openSqliteStateStore } from '../state/sqlite_store.js';
import { TEST_RELAYER_DEPLOYMENT } from '../state/test_fixtures.js';
import type { KnownSIPA, StateStore } from '../state/types.js';
import { DepositSweepSubmitter } from './submitter.js';

const TOKEN = EthAddress.random();
const REGISTRY = EthAddress.random();
const POOL = EthAddress.random();
const FEE_STORE = EthAddress.random();
const SIPA = EthAddress.random();
const SENDER = EthAddress.random();
const SUBSIDY_MANAGER = EthAddress.random();
const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';

const KNOWN_SIPA: KnownSIPA = {
  registry: REGISTRY,
  sipaBroadcaster: AztecAddress.fromString(`0x${'22'.repeat(32)}`),
  l2LogId: '5:0xtx:0',
  recipientHash: Buffer32.fromString(`0x${'ab'.repeat(32)}`),
  recoveryAddress: EthAddress.random(),
  rollupVersion: 4n,
  depositPool: POOL,
  depositFeeStore: FEE_STORE,
  depositAddress: SIPA,
};

const SWEEP_TARGET = { depositAddress: SIPA, token: TOKEN };
const JOB_ID = `1:${SIPA.toString()}:${TOKEN.toString()}`;
const NOW = new Date('2026-06-22T00:00:00.000Z');

function makeConfig(overrides: Partial<DepositSubmissionConfig> = {}): DepositSubmissionConfig {
  return {
    subsidyManager: SUBSIDY_MANAGER,
    rewardReceiver: undefined,
    minProfit: 0n,
    gasSafetyMultiplier: 1,
    maxFeePerGas: undefined,
    allowUnprofitable: true,
    multicall3Address: EthAddress.fromString(MULTICALL3),
    retryBackoffMs: 30_000,
    maxAttempts: 5,
    ...overrides,
  };
}

interface FakeClientOpts {
  balance?: bigint;
  /** Balance returned on the second read (after a failed simulation), if different. */
  balanceAfter?: bigint;
  deployed?: boolean;
  rollupVersion?: number;
  gas?: bigint | Error;
  receipts?: Record<string, { status: 'success' | 'reverted' }>;
}

function fakeClient(opts: FakeClientOpts = {}) {
  let balanceReads = 0;
  const balances = [opts.balance ?? 1_000n, opts.balanceAfter ?? opts.balance ?? 1_000n];
  return {
    readContract: jest.fn((args: { functionName: string }) => {
      if (args.functionName === 'balanceOf') {
        const value = balances[Math.min(balanceReads, balances.length - 1)];
        balanceReads++;
        return Promise.resolve(value);
      }
      if (args.functionName === 'rollupVersion') {
        return Promise.resolve(opts.rollupVersion ?? 4);
      }
      throw new Error(`unexpected readContract ${args.functionName}`);
    }),
    getCode: jest.fn(() => Promise.resolve(opts.deployed ? '0x6001' : '0x')),
    estimateGas: jest.fn(() =>
      opts.gas instanceof Error ? Promise.reject(opts.gas) : Promise.resolve(opts.gas ?? 100_000n),
    ),
    estimateFeesPerGas: jest.fn(() => Promise.resolve({ maxFeePerGas: 10n, maxPriorityFeePerGas: 1n })),
    getTransactionReceipt: jest.fn(({ hash }: { hash: string }) => {
      const receipt = opts.receipts?.[hash];
      return receipt ? Promise.resolve(receipt) : Promise.reject(new Error('receipt not found'));
    }),
  } as any;
}

function fakeWallet(opts: { sendError?: Error } = {}) {
  let nonce = 0;
  let txCounter = 0;
  const reset = jest.fn();
  const prepareTransactionRequest = jest.fn((req: Record<string, unknown>) =>
    Promise.resolve({ ...req, nonce: nonce++ }),
  );
  const sendRawTransaction = jest.fn(() =>
    opts.sendError
      ? Promise.reject(opts.sendError)
      : Promise.resolve(`0x${(++txCounter).toString(16).padStart(64, '0')}`),
  );
  return {
    account: { address: SENDER.toString(), nonceManager: { reset } },
    prepareTransactionRequest,
    signTransaction: jest.fn(() => Promise.resolve('0xsigned')),
    sendRawTransaction,
    reset,
  } as any;
}

function fakeResolver(inScope = true) {
  return { inScopePools: jest.fn(() => Promise.resolve({ match: () => ({ inScope }) })) } as any;
}

function makeSubmitter(
  store: StateStore,
  opts: {
    client?: ReturnType<typeof fakeClient>;
    wallet?: ReturnType<typeof fakeWallet>;
    resolver?: ReturnType<typeof fakeResolver>;
    config?: DepositSubmissionConfig;
    dateProvider?: ManualDateProvider;
  } = {},
): DepositSweepSubmitter {
  return new DepositSweepSubmitter({
    publicClient: opts.client ?? fakeClient(),
    walletClient: opts.wallet,
    store,
    resolverReader: opts.resolver ?? fakeResolver(),
    registry: REGISTRY,
    token: TOKEN,
    chainId: 1n,
    config: opts.config ?? makeConfig(),
    dateProvider: opts.dateProvider ?? new ManualDateProvider(NOW.getTime()),
  });
}

async function seedTarget(store: StateStore): Promise<void> {
  await store.upsertKnownSIPA(KNOWN_SIPA);
  await store.upsertPendingSIPASweep(SWEEP_TARGET);
}

describe('DepositSweepSubmitter', () => {
  it('deploys and sweeps an undeployed SIPA via Multicall3, then confirms', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const dateProvider = new ManualDateProvider(NOW.getTime());
      const client = fakeClient({ deployed: false });
      const wallet = fakeWallet();
      const submitter = makeSubmitter(store, { client, wallet, dateProvider });

      const summary = await submitter.runOnce();
      expect(summary.submitted).toBe(1);

      // Undeployed -> batched through Multicall3.
      expect(wallet.prepareTransactionRequest).toHaveBeenCalledWith(
        expect.objectContaining({ to: MULTICALL3.toLowerCase() }),
      );
      const attempts = await store.listTxAttempts({ jobKind: 'deposit', jobId: JOB_ID });
      expect(attempts).toHaveLength(1);
      expect(attempts[0]).toMatchObject({ status: 'pending', nonce: 0 });
      // Target stays until confirmed.
      await expect(store.getPendingSIPASweep(SWEEP_TARGET)).resolves.toBeDefined();

      // Advance past the backoff and confirm the tx.
      dateProvider.advanceTimeMs(31_000);
      client.getTransactionReceipt.mockImplementation(() => Promise.resolve({ status: 'success' }));

      const second = await submitter.runOnce();
      expect(second.confirmed).toBe(1);
      await expect(store.getPendingSIPASweep(SWEEP_TARGET)).resolves.toBeUndefined();
      const finalAttempts = await store.listTxAttempts({ jobKind: 'deposit', jobId: JOB_ID });
      expect(finalAttempts[0]).toMatchObject({ status: 'confirmed', nonce: 0 });
    });
  });

  it('sweeps a deployed SIPA directly without Multicall3', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const client = fakeClient({ deployed: true });
      const wallet = fakeWallet();

      await makeSubmitter(store, { client, wallet }).runOnce();

      expect(wallet.prepareTransactionRequest).toHaveBeenCalledWith(expect.objectContaining({ to: SIPA.toString() }));
    });
  });

  it('deletes a target whose balance is zero without submitting', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const client = fakeClient({ balance: 0n });
      const wallet = fakeWallet();

      const summary = await makeSubmitter(store, { client, wallet }).runOnce();

      expect(summary.deleted).toBe(1);
      expect(wallet.sendRawTransaction).not.toHaveBeenCalled();
      await expect(store.getPendingSIPASweep(SWEEP_TARGET)).resolves.toBeUndefined();
    });
  });

  it('defers a target whose pool is no longer in scope', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const wallet = fakeWallet();

      await makeSubmitter(store, { wallet, resolver: fakeResolver(false) }).runOnce();

      expect(wallet.sendRawTransaction).not.toHaveBeenCalled();
      const target = await store.getPendingSIPASweep(SWEEP_TARGET);
      expect(target?.nextCheckAt).toBeDefined();
      expect(target?.lastReason).toBeUndefined();
    });
  });

  it('treats a simulation revert with a drained balance as terminal', async () => {
    await withStore(async store => {
      await seedTarget(store);
      // First balance read nonzero, simulation reverts, second read shows it was swept.
      const client = fakeClient({ balance: 1_000n, balanceAfter: 0n, gas: new Error('execution reverted') });
      const wallet = fakeWallet();

      const summary = await makeSubmitter(store, { client, wallet }).runOnce();

      expect(summary.deleted).toBe(1);
      expect(wallet.sendRawTransaction).not.toHaveBeenCalled();
      await expect(store.getPendingSIPASweep(SWEEP_TARGET)).resolves.toBeUndefined();
    });
  });

  it('defers an unprofitable sweep with a reason', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const wallet = fakeWallet();
      const config = makeConfig({ allowUnprofitable: false });

      await makeSubmitter(store, { wallet, config }).runOnce();

      expect(wallet.sendRawTransaction).not.toHaveBeenCalled();
      const target = await store.getPendingSIPASweep(SWEEP_TARGET);
      expect(target?.lastReason).toBe('unprofitable');
      expect(target?.nextCheckAt).toBeDefined();
    });
  });

  it('runs read-only with no wallet client: simulates but never broadcasts', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const client = fakeClient();

      const summary = await makeSubmitter(store, { client, wallet: undefined }).runOnce();

      expect(summary.submitted).toBe(0);
      expect(client.estimateGas).toHaveBeenCalled();
      await expect(store.listTxAttempts({ jobKind: 'deposit', jobId: JOB_ID })).resolves.toHaveLength(0);
      await expect(store.getPendingSIPASweep(SWEEP_TARGET)).resolves.toBeDefined();
    });
  });

  it('does not resubmit while an attempt is still pending', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const dateProvider = new ManualDateProvider(NOW.getTime());
      const wallet = fakeWallet();
      const client = fakeClient();
      const submitter = makeSubmitter(store, { client, wallet, dateProvider });

      await submitter.runOnce();
      expect(wallet.sendRawTransaction).toHaveBeenCalledTimes(1);

      // Next due cycle: receipt still missing -> no new broadcast.
      dateProvider.advanceTimeMs(31_000);
      await submitter.runOnce();
      expect(wallet.sendRawTransaction).toHaveBeenCalledTimes(1);
    });
  });

  it('pipelines multiple due targets with sequential nonces', async () => {
    await withStore(async store => {
      const other = EthAddress.random();
      await store.upsertKnownSIPA(KNOWN_SIPA);
      await store.upsertKnownSIPA({ ...KNOWN_SIPA, l2LogId: '6:0xtx:0', depositAddress: other });
      await store.upsertPendingSIPASweep(SWEEP_TARGET);
      await store.upsertPendingSIPASweep({ depositAddress: other, token: TOKEN });
      const wallet = fakeWallet();

      const summary = await makeSubmitter(store, { wallet }).runOnce();

      expect(summary.submitted).toBe(2);
      expect(wallet.sendRawTransaction).toHaveBeenCalledTimes(2);
      const nonces = wallet.prepareTransactionRequest.mock.results.map(
        (r: any) => r.value as Promise<{ nonce: number }>,
      );
      expect(await Promise.all(nonces).then(rs => rs.map(r => r.nonce))).toEqual([0, 1]);
    });
  });

  it('resets the nonce manager when a broadcast fails', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const wallet = fakeWallet({ sendError: new Error('replacement underpriced') });

      await makeSubmitter(store, { wallet }).runOnce();

      expect(wallet.reset).toHaveBeenCalled();
      await expect(store.listTxAttempts({ jobKind: 'deposit', jobId: JOB_ID })).resolves.toHaveLength(0);
      const target = await store.getPendingSIPASweep(SWEEP_TARGET);
      expect(target?.nextCheckAt).toBeDefined();
    });
  });
});

async function withStore(fn: (store: StateStore) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'oxide-relayer-submitter-'));
  const store = await openSqliteStateStore(path.join(dir, 'state.sqlite3'), TEST_RELAYER_DEPLOYMENT);
  try {
    await fn(store);
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
}
