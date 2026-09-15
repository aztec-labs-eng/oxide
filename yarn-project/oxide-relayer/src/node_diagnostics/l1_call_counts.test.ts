import { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Buffer32 } from '@aztec/foundation/buffer';

import { AccountMetadataRegistryAbi, IFPCFunderAbi, OperationExecutorAbi, TestERC20Abi } from '@oxide/l1-contracts';
import { L1OperationCondition } from '@oxide/oxide-lib/l1_operation_calldata.js';
import type { SanctionsList } from '@oxide/watcher-lib/sanctions';

import type { RelayerL1TxUtils } from '@atlatl/atlatl-js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Hex } from 'viem';

import { DepositSyncer } from '../deposits/deposit_syncer.js';
import { getL1PublicClient } from '../deposits/l1_utils.js';
import { ResolverRegistryReader } from '../deposits/resolver_registry.js';
import { FpcFunderCaller } from '../fpc_funding/fpc_funder_caller.js';
import { BalanceWatcher } from '../l1_operations/l1_operation_condition.js';
import { openSqliteStateStore } from '../state/sqlite_store.js';
import { TEST_RELAYER_DEPLOYMENT } from '../state/test_fixtures.js';
import { type KnownSIPA, LogCursorSources, type PendingL1Operation, type StateStore } from '../state/types.js';
import { type FakeL1Rpc, REVERT, defaultBlockHash, startFakeL1Rpc } from './fake_l1_rpc.js';

const CHAIN_ID = 1;
const HEAD = 1_000_000;
const PROD_LOG_SCAN_WINDOW = 25n;
const REORG_DEPTH = 64n;
const WINDOWS_PER_REWIND = Number((REORG_DEPTH + 1n + PROD_LOG_SCAN_WINDOW - 1n) / PROD_LOG_SCAN_WINDOW);

const address = (index: number) => `0x${index.toString(16).padStart(40, '0')}` as Hex;
const TOKENS = [address(0x10), address(0x11), address(0x12)];
const SIPA = EthAddress.random();
const RESOLVER = EthAddress.random();
const REGISTRY = address(0x20);
const FPC_FUNDER = address(0x30);
const EXECUTOR = address(0x40);

const sdnList: SanctionsList = { isListed: () => false };

const knownSipa: KnownSIPA = {
  registry: EthAddress.fromString(REGISTRY),
  sipaBroadcaster: AztecAddress.fromStringUnsafe(TEST_RELAYER_DEPLOYMENT.sipaBroadcaster!),
  l2LogId: '5:0xtx:0',
  implementation: EthAddress.random(),
  intentHash: Buffer32.fromString(`0x${'ab'.repeat(32)}`),
  intentPayload: Buffer.from('abcdef', 'hex'),
  recoveryCommitment: Buffer32.fromString(`0x00${'cd'.repeat(31)}`),
  rollupVersion: 4n,
  depositPool: EthAddress.random(),
  resweepable: true,
  sipa: SIPA,
};

const balanceOperation: PendingL1Operation = {
  operationId: `0x01${'ab'.repeat(31)}`,
  sipaBroadcaster: knownSipa.sipaBroadcaster,
  l2TxHash: `0x${'11'.repeat(32)}`,
  l2BlockNumber: 5n,
  target: EthAddress.random(),
  payoutToken: EthAddress.fromString(TOKENS[0]),
  calldata: Buffer.from('deadbeef', 'hex'),
  condition: L1OperationCondition.balance(EthAddress.fromString(TOKENS[0]), SIPA),
  status: 'waiting',
  attempts: 0,
};

type Counts = { getBlockByNumber?: number; getLogs?: number; call?: number };

const rpc = (counts: Counts): Record<string, number> =>
  Object.fromEntries(Object.entries(counts).map(([method, count]) => [`eth_${method}`, count]));

interface Relayer {
  store: StateStore;
  deposits: DepositSyncer;
  balances: BalanceWatcher;
  resolvers: ResolverRegistryReader;
  fpcFunding: FpcFunderCaller;
}

describe('relayer L1 calls per poll cycle', () => {
  let l1: FakeL1Rpc;
  let tmpDir: string;
  let publicClient: Awaited<ReturnType<typeof getL1PublicClient>>['publicClient'];
  const stores: Awaited<ReturnType<typeof openSqliteStateStore>>[] = [];

  beforeAll(async () => {
    const erc20 = { abi: TestERC20Abi, answers: { balanceOf: 0n } };
    l1 = await startFakeL1Rpc({
      chainId: CHAIN_ID,
      blockNumber: HEAD,
      hashAt: defaultBlockHash,
      contracts: {
        [TOKENS[0]]: erc20,
        [TOKENS[1]]: erc20,
        [TOKENS[2]]: erc20,
        [REGISTRY]: {
          abi: AccountMetadataRegistryAbi,
          answers: {
            resolverOperators: [
              { x: 0n, y: 0n },
              `0x${'00'.repeat(32)}`,
              'https://resolver.example',
              TEST_RELAYER_DEPLOYMENT.portal,
            ],
          },
        },
        [FPC_FUNDER]: { abi: IFPCFunderAbi, answers: { inputToken: TOKENS[0] } },
        [EXECUTOR]: { abi: OperationExecutorAbi, answers: { execute: REVERT } },
      },
    });
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'relayer-l1-calls-'));
    const node = { getNodeInfo: () => Promise.resolve({ l1ChainId: CHAIN_ID }) } as any;
    ({ publicClient } = await getL1PublicClient(l1.url, node));
  });

  afterAll(async () => {
    await Promise.all(stores.map(store => store.close()));
    await rm(tmpDir, { recursive: true, force: true });
    await l1.stop();
  });

  beforeEach(() => {
    l1.setBlockNumber(HEAD);
    l1.reset();
  });

  async function caughtUpRelayer(name: string, opts: { cursor?: boolean } = {}): Promise<Relayer> {
    const store = await openSqliteStateStore(path.join(tmpDir, `${name}.sqlite3`), TEST_RELAYER_DEPLOYMENT);
    stores.push(store);
    await store.upsertKnownSIPA(knownSipa);
    await store.markSIPABalanceChecked(SIPA);
    if (opts.cursor ?? true) {
      await store.upsertL1Cursor({
        source: LogCursorSources.l1TransferDiscovery,
        address: EthAddress.ZERO,
        blockNumber: BigInt(HEAD),
        blockHash: defaultBlockHash(HEAD),
        lastPolledAt: new Date(),
      });
    }
    const tokens = TOKENS.map(EthAddress.fromString);
    const l1TxUtils = {
      client: publicClient,
      getSenderAddress: () => EthAddress.random(),
    } as unknown as RelayerL1TxUtils;
    return {
      store,
      deposits: new DepositSyncer({
        publicClient,
        store,
        tokens,
        chainId: BigInt(CHAIN_ID),
        logWindow: PROD_LOG_SCAN_WINDOW,
        sanctionsList: sdnList,
      }),
      balances: new BalanceWatcher({ publicClient, store, tokens, logWindow: PROD_LOG_SCAN_WINDOW }),
      resolvers: new ResolverRegistryReader({
        publicClient,
        registry: EthAddress.fromString(REGISTRY),
        accountMetadataRegistry: EthAddress.fromString(REGISTRY),
        scope: 'allowlist',
        allowlist: [RESOLVER],
      }),
      fpcFunding: FpcFunderCaller.create({
        fpcFunder: EthAddress.fromString(FPC_FUNDER),
        executor: EthAddress.fromString(EXECUTOR),
        l1TxUtils,
        priceOracle: { weiToUSD: () => Promise.resolve(0n) } as any,
        allowUnprofitable: true,
      }),
    };
  }

  async function measure(run: () => Promise<unknown>): Promise<Record<string, number>> {
    l1.reset();
    await run();
    expect(l1.unknownCalls).toEqual([]);
    return l1.counts();
  }

  describe('deposits mode: the transfer scan', () => {
    it('costs two block reads and no log read when the tip did not move', async () => {
      const relayer = await caughtUpRelayer('deposits-idle');
      await expect(measure(() => relayer.deposits.runOnce())).resolves.toEqual(rpc({ getBlockByNumber: 2 }));
    });

    it('costs two block reads and one log read for every new block', async () => {
      const relayer = await caughtUpRelayer('deposits-block');
      l1.setBlockNumber(HEAD + 1);
      await expect(measure(() => relayer.deposits.runOnce())).resolves.toEqual(
        rpc({
          getBlockByNumber: 2,
          getLogs: 1,
        }),
      );
    });

    it('costs one log read per window on a reorg rewind and on a cold start', async () => {
      const rewound = await caughtUpRelayer('deposits-reorg');
      await rewound.store.upsertL1Cursor({
        source: LogCursorSources.l1TransferDiscovery,
        address: EthAddress.ZERO,
        blockNumber: BigInt(HEAD),
        blockHash: `0x${'ee'.repeat(32)}`,
        lastPolledAt: new Date(),
      });
      await expect(measure(() => rewound.deposits.runOnce())).resolves.toEqual(
        rpc({
          getBlockByNumber: 2,
          getLogs: WINDOWS_PER_REWIND,
        }),
      );

      const fresh = await caughtUpRelayer('deposits-cold', { cursor: false });
      await expect(measure(() => fresh.deposits.runOnce())).resolves.toEqual(
        rpc({
          getBlockByNumber: 1,
          getLogs: WINDOWS_PER_REWIND,
        }),
      );
    });
  });

  describe('l1-operations mode: the balance watcher', () => {
    it('costs nothing while no operation waits on a balance', async () => {
      const relayer = await caughtUpRelayer('balances-idle');
      l1.setBlockNumber(HEAD + 1);
      await expect(measure(() => relayer.balances.runOnce())).resolves.toEqual({});
    });

    it('costs one pinned balance read and two block reads on the cycle that seeds the scan, then one log read per block', async () => {
      const relayer = await caughtUpRelayer('balances-waiting');
      await relayer.store.upsertPendingL1Operation(balanceOperation);
      await expect(measure(() => relayer.balances.runOnce())).resolves.toEqual(
        rpc({
          call: 1,
          getBlockByNumber: 2,
        }),
      );
      l1.setBlockNumber(HEAD + 1);
      await expect(measure(() => relayer.balances.runOnce())).resolves.toEqual(
        rpc({
          getBlockByNumber: 2,
          getLogs: 1,
        }),
      );
    });
  });

  describe('deposits mode: the resolver scope read', () => {
    it('costs one contract read per allowlisted resolver on every call', async () => {
      const relayer = await caughtUpRelayer('resolvers');
      await expect(measure(() => relayer.resolvers.inScopePools())).resolves.toEqual(rpc({ call: 1 }));
      await expect(measure(() => relayer.resolvers.inScopePools())).resolves.toEqual(rpc({ call: 1 }));
    });
  });

  describe('fpc-funding mode', () => {
    it('costs one input-token read once and one quote per cycle', async () => {
      const relayer = await caughtUpRelayer('fpc');
      await expect(measure(() => relayer.fpcFunding.runOnce())).resolves.toEqual(rpc({ call: 2 }));
      await expect(measure(() => relayer.fpcFunding.runOnce())).resolves.toEqual(rpc({ call: 1 }));
    });
  });

  describe('two relayers on one key', () => {
    it('cost twice one relayer for one new block', async () => {
      const first = await caughtUpRelayer('pair-a');
      const second = await caughtUpRelayer('pair-b');
      const cycle = async (relayer: Relayer) => {
        await relayer.deposits.runOnce();
        await relayer.balances.runOnce();
        await relayer.resolvers.inScopePools();
      };
      l1.setBlockNumber(HEAD + 1);
      const one = await measure(() => cycle(first));
      l1.setBlockNumber(HEAD + 2);
      const two = await measure(async () => {
        await cycle(first);
        await cycle(second);
      });
      expect(one).toEqual(rpc({ getBlockByNumber: 2, getLogs: 1, call: 1 }));
      expect(two).toEqual(rpc({ getBlockByNumber: 4, getLogs: 2, call: 2 }));
    });
  });
});
