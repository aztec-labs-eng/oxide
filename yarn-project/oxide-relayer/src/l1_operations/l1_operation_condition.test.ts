import { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import { TxHash } from '@aztec-labs/stdlib/tx';

import { NATIVE_ETH } from '@oxide/l1-contracts/deposit_tokens.js';
import { MULTICALL3_ADDRESS } from '@oxide/l1-contracts/sipa_sweep_operation.js';
import { L1OperationCondition } from '@oxide/oxide-lib/l1_operation_calldata.js';

import { describe, expect, it, jest } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { PublicClient } from 'viem';

import { openSqliteStateStore } from '../state/sqlite_store.js';
import { TEST_RELAYER_DEPLOYMENT } from '../state/test_fixtures.js';
import type { PendingL1Operation, StateStore } from '../state/types.js';
import {
  BALANCE_READS_PER_CALL,
  BalanceWatcher,
  OutboxWatcher,
  readRecipientBalances,
} from './l1_operation_condition.js';
import type { OutboxStatus, WithdrawalCompletion } from './withdrawal_completion.js';

const BROADCASTER = AztecAddress.fromBigIntUnsafe(7n);
const TOKEN = EthAddress.random();
const SIPA = EthAddress.random();
const L2_TX = TxHash.random();

const CHAIN_TIP = 4_321n;

const BALANCE_CONDITION: L1OperationCondition = L1OperationCondition.balance(TOKEN, SIPA);
const ETH_CONDITION: L1OperationCondition = L1OperationCondition.balance(NATIVE_ETH, SIPA);
const MAX_AGE_MS = 48 * 60 * 60_000;

function operation(condition: L1OperationCondition, overrides: Partial<PendingL1Operation> = {}): PendingL1Operation {
  return {
    operationId: `0x${condition.kind.toString(16).padStart(2, '0')}${'ab'.repeat(31)}`,
    broadcaster: BROADCASTER,
    l2TxHash: L2_TX.toString(),
    l2BlockNumber: 5n,
    target: EthAddress.random(),
    payoutToken: TOKEN,
    calldata: Buffer.from('deadbeef', 'hex'),
    condition,
    status: 'waiting',
    attempts: 0,
    createdAt: new Date(),
    ...overrides,
  };
}

interface ClientOpts {
  balance?: bigint;
  ethBalance?: bigint;
  /** A token whose reads fail. */
  failingToken?: EthAddress;
  tip?: bigint;
}

function fakePublicClient(opts: ClientOpts = {}) {
  return {
    multicall: jest.fn((args: { contracts: ReadCall[] }) =>
      Promise.resolve(args.contracts.map(read => readResult(read, opts))),
    ),
  } as unknown as PublicClient;
}

type ReadCall = { address: string; functionName: string };

function readResult(read: ReadCall, opts: ClientOpts) {
  if (read.functionName === 'getBlockNumber') {
    return { status: 'success', result: opts.tip ?? CHAIN_TIP };
  }
  if (opts.failingToken?.equals(EthAddress.fromString(read.address))) {
    return { status: 'failure', error: new Error('balanceOf reverted') };
  }
  const result = read.functionName === 'getEthBalance' ? (opts.ethBalance ?? 0n) : (opts.balance ?? 0n);
  return { status: 'success', result };
}

function balanceWatcher(store: StateStore, client: PublicClient = fakePublicClient()) {
  return new BalanceWatcher({ publicClient: client, store, maxAgeMs: MAX_AGE_MS });
}

const multicalls = (client: PublicClient) => (client.multicall as unknown as jest.Mock).mock.calls;

/** The balance reads of each Multicall3 call, without its block number read. */
const balanceReadsOf = (client: PublicClient) =>
  multicalls(client).map(([args]) =>
    (args as { contracts: ReadCall[] }).contracts.filter(read => read.functionName === 'balanceOf'),
  );

describe('BalanceWatcher', () => {
  it('reads nothing from L1 while no operation waits on a balance', async () => {
    await withStore(async store => {
      const client = fakePublicClient();

      await expect(balanceWatcher(store, client).runOnce()).resolves.toBe(0);

      expect(multicalls(client)).toHaveLength(0);
    });
  });

  describe('max age', () => {
    it('drops a waiting Balance operation older than the max age and then reads nothing from L1', async () => {
      await withStore(async store => {
        const expired = operation(BALANCE_CONDITION, { createdAt: new Date(Date.now() - MAX_AGE_MS - 1_000) });
        await store.upsertPendingL1Operation(expired);
        const client = fakePublicClient({ balance: 7n });

        await expect(balanceWatcher(store, client).runOnce()).resolves.toBe(0);

        await expect(store.getPendingL1Operation(expired.operationId)).resolves.toMatchObject({ status: 'dropped' });
        expect(multicalls(client)).toHaveLength(0);
      });
    });

    it('keeps a waiting Balance operation below the max age', async () => {
      await withStore(async store => {
        const recent = operation(BALANCE_CONDITION, { createdAt: new Date(Date.now() - MAX_AGE_MS + 60_000) });
        await store.upsertPendingL1Operation(recent);

        await balanceWatcher(store, fakePublicClient()).runOnce();

        await expect(store.getPendingL1Operation(recent.operationId)).resolves.toMatchObject({ status: 'waiting' });
      });
    });

    it('does not drop a waiting operation of another condition kind', async () => {
      await withStore(async store => {
        const withdrawal = operation(L1OperationCondition.messageInOutbox(), {
          createdAt: new Date(Date.now() - MAX_AGE_MS - 1_000),
        });
        await store.upsertPendingL1Operation(withdrawal);

        await balanceWatcher(store, fakePublicClient()).runOnce();

        await expect(store.getPendingL1Operation(withdrawal.operationId)).resolves.toMatchObject({ status: 'waiting' });
      });
    });
  });

  it('marks an operation pending when its recipient holds the token at the chain tip', async () => {
    await withStore(async store => {
      const waiting = operation(BALANCE_CONDITION);
      await store.upsertPendingL1Operation(waiting);
      const client = fakePublicClient({ balance: 7n });

      await expect(balanceWatcher(store, client).runOnce()).resolves.toBe(1);

      await expect(store.getPendingL1Operation(waiting.operationId)).resolves.toMatchObject({ status: 'pending' });
      expect(multicalls(client)[0][0]).toMatchObject({
        contracts: [
          { address: MULTICALL3_ADDRESS, functionName: 'getBlockNumber' },
          { address: TOKEN.toString(), functionName: 'balanceOf', args: [SIPA.toString()] },
        ],
        multicallAddress: MULTICALL3_ADDRESS,
      });
    });
  });

  it('reads an empty recipient again on each poll, and marks it pending once it is funded', async () => {
    await withStore(async store => {
      const waiting = operation(BALANCE_CONDITION);
      await store.upsertPendingL1Operation(waiting);
      const empty = fakePublicClient();

      await expect(balanceWatcher(store, empty).runOnce()).resolves.toBe(0);
      await expect(balanceWatcher(store, empty).runOnce()).resolves.toBe(0);
      expect(multicalls(empty)).toHaveLength(2);
      await expect(store.getPendingL1Operation(waiting.operationId)).resolves.toMatchObject({ status: 'waiting' });

      const funded = fakePublicClient({ tip: CHAIN_TIP + 1n, balance: 7n });
      await expect(balanceWatcher(store, funded).runOnce()).resolves.toBe(1);
      await expect(store.getPendingL1Operation(waiting.operationId)).resolves.toMatchObject({ status: 'pending' });
    });
  });

  it('reads a token balance and an ETH balance in the same call', async () => {
    await withStore(async store => {
      const token = operation(BALANCE_CONDITION);
      const eth = operation(ETH_CONDITION, { operationId: `0x${'ee'.repeat(32)}` });
      await store.upsertPendingL1Operation(token, eth);
      const client = fakePublicClient({ ethBalance: 7n });

      await expect(balanceWatcher(store, client).runOnce()).resolves.toBe(1);

      expect(multicalls(client)).toHaveLength(1);
      expect(multicalls(client)[0][0]).toMatchObject({
        contracts: expect.arrayContaining([
          expect.objectContaining({ address: TOKEN.toString(), functionName: 'balanceOf' }),
          expect.objectContaining({
            address: MULTICALL3_ADDRESS,
            functionName: 'getEthBalance',
            args: [SIPA.toString()],
          }),
        ]),
      });
      await expect(store.getPendingL1Operation(eth.operationId)).resolves.toMatchObject({ status: 'pending' });
      await expect(store.getPendingL1Operation(token.operationId)).resolves.toMatchObject({ status: 'waiting' });
    });
  });

  it('marks every operation that waits on one funded recipient pending', async () => {
    await withStore(async store => {
      const first = operation(BALANCE_CONDITION, { operationId: `0x${'11'.repeat(32)}` });
      const second = operation(BALANCE_CONDITION, { operationId: `0x${'22'.repeat(32)}` });
      await store.upsertPendingL1Operation(first, second);

      await expect(balanceWatcher(store, fakePublicClient({ balance: 1_000n })).runOnce()).resolves.toBe(2);

      await expect(store.getPendingL1Operation(first.operationId)).resolves.toMatchObject({ status: 'pending' });
      await expect(store.getPendingL1Operation(second.operationId)).resolves.toMatchObject({ status: 'pending' });
    });
  });

  it('keeps an operation waiting when the balance read fails, and reads it on the next poll', async () => {
    await withStore(async store => {
      const waiting = operation(BALANCE_CONDITION);
      await store.upsertPendingL1Operation(waiting);
      const client = fakePublicClient({ balance: 3n });
      jest.mocked(client.multicall).mockRejectedValueOnce(new Error('RPC unavailable'));
      const watcher = balanceWatcher(store, client);

      await expect(watcher.runOnce()).rejects.toThrow('RPC unavailable');
      await expect(store.getPendingL1Operation(waiting.operationId)).resolves.toMatchObject({ status: 'waiting' });
      await expect(watcher.runOnce()).resolves.toBe(1);
      await expect(store.getPendingL1Operation(waiting.operationId)).resolves.toMatchObject({ status: 'pending' });
    });
  });

  it('keeps an operation waiting when its read fails, and marks the other funded operations pending', async () => {
    await withStore(async store => {
      const failingToken = EthAddress.random();
      const failing = operation(L1OperationCondition.balance(failingToken, SIPA), {
        operationId: `0x${'11'.repeat(32)}`,
      });
      const funded = operation(BALANCE_CONDITION, { operationId: `0x${'22'.repeat(32)}` });
      await store.upsertPendingL1Operation(failing, funded);
      const client = fakePublicClient({ balance: 3n, failingToken });

      await expect(balanceWatcher(store, client).runOnce()).resolves.toBe(1);

      await expect(store.getPendingL1Operation(failing.operationId)).resolves.toMatchObject({ status: 'waiting' });
      await expect(store.getPendingL1Operation(funded.operationId)).resolves.toMatchObject({ status: 'pending' });
    });
  });
});

describe('readRecipientBalances', () => {
  it('splits the reads into Multicall3 calls of `BALANCE_READS_PER_CALL` reads, in order', async () => {
    const holdings = Array.from({ length: BALANCE_READS_PER_CALL + 1 }, () => ({
      token: TOKEN,
      recipient: EthAddress.random(),
    }));
    const client = fakePublicClient({ balance: 5n });

    await expect(readRecipientBalances(client, holdings)).resolves.toEqual(
      holdings.map(() => ({ balance: 5n, block: CHAIN_TIP })),
    );

    expect(balanceReadsOf(client).map(reads => reads.length)).toEqual([BALANCE_READS_PER_CALL, 1]);
    expect(balanceReadsOf(client)[1]).toMatchObject([
      { args: [holdings[BALANCE_READS_PER_CALL].recipient.toString()] },
    ]);
  });
});

function fakeCompletion(statuses: OutboxStatus[]): WithdrawalCompletion {
  const outboxStatus = jest.fn(() => Promise.resolve(statuses.shift() ?? statuses[0]!));
  return { outboxStatus } as unknown as WithdrawalCompletion;
}

describe('OutboxWatcher', () => {
  const IN_OUTBOX: L1OperationCondition = L1OperationCondition.messageInOutbox();

  it('leaves an operation waiting while its message has no Outbox witness', async () => {
    await withStore(async store => {
      const waiting = operation(IN_OUTBOX);
      await store.upsertPendingL1Operation(waiting);

      const completion = fakeCompletion([{ status: 'waiting' }]);
      await expect(new OutboxWatcher({ completion, store }).runOnce()).resolves.toBe(0);
      await expect(store.getPendingL1Operation(waiting.operationId)).resolves.toMatchObject({ status: 'waiting' });
    });
  });

  it('marks an operation pending once its message is in the Outbox', async () => {
    await withStore(async store => {
      const waiting = operation(IN_OUTBOX);
      await store.upsertPendingL1Operation(waiting);

      const completion = fakeCompletion([{ status: 'ready' }]);
      await expect(new OutboxWatcher({ completion, store }).runOnce()).resolves.toBe(1);
      await expect(store.getPendingL1Operation(waiting.operationId)).resolves.toMatchObject({ status: 'pending' });
    });
  });

  it('drops an operation whose tx carries no completable withdrawal', async () => {
    await withStore(async store => {
      const waiting = operation(IN_OUTBOX);
      await store.upsertPendingL1Operation(waiting);

      const completion = fakeCompletion([{ status: 'unrecoverable', reason: 'malformed request' }]);
      await expect(new OutboxWatcher({ completion, store }).runOnce()).resolves.toBe(0);
      await expect(store.getPendingL1Operation(waiting.operationId)).resolves.toMatchObject({ status: 'dropped' });
    });
  });
});

async function withStore(fn: (store: StateStore) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'oxide-relayer-l1-op-condition-'));
  const store = await openSqliteStateStore(path.join(dir, 'state.sqlite3'), TEST_RELAYER_DEPLOYMENT);
  try {
    await fn(store);
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
}
