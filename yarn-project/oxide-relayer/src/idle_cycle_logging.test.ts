import { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import type { AztecNode } from '@aztec/aztec.js/node';
import { BlockHash } from '@aztec/stdlib/block';
import { TxHash } from '@aztec/stdlib/tx';
import type { Tx } from '@aztec/stdlib/tx';

import { encodeDepositIntentData, encodeIntentPayload } from '@oxide/l1-contracts';
import { packIntentPayload } from '@oxide/oxide-lib/intent_payload.js';
import type { SanctionsList } from '@oxide/watcher-lib/sanctions';

import type { ChainlinkPriceOracle, RelayerL1TxUtils } from '@atlatl/atlatl-js';
import { describe, expect, it, jest } from '@jest/globals';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { keccak256 } from 'viem';

import { DepositRelayer } from './deposits/deposit_relayer.js';
import { sipaBroadcastEventSelector } from './deposits/sipa_broadcast.js';
import { FpcFunderCaller } from './fpc_funding/fpc_funder_caller.js';
import { L1OperationRelayer } from './l1_operations/l1_operation_relayer.js';
import { LogRecorder, OPERATOR_LEVELS } from './log_recorder.js';
import { openSqliteStateStore } from './state/sqlite_store.js';
import { TEST_RELAYER_DEPLOYMENT } from './state/test_fixtures.js';
import type { KnownSIPA, StateStore } from './state/types.js';

/** Known SIPAs sitting in the re-scanned unproven window. */
const BROADCAST_COUNT = 3;
/** Idle poll cycles the measurement drives, after one warm-up cycle settles the start-up work. */
const CYCLES = 10;

/**
 * Operator-visible lines the measurement expects, keyed by event. A steady-state idle cycle must reach an empty
 * table: every line left here repeats without a state change behind it.
 */
const EXPECTED_DEPOSIT_LINES: Record<string, number> = {
  ['sipa_discovered']: BROADCAST_COUNT * CYCLES,
  ['deposit_poll_cycle']: CYCLES,
  ['deposit_sweep_poll']: CYCLES,
  ['deposit_sweep_deferred']: CYCLES,
};

/** Operator-visible lines the L1 operation loop writes while one pending operation stays unprofitable. */
const EXPECTED_L1_OPERATION_LINES: Record<string, number> = {
  ['l1_operation_poll']: CYCLES,
  ['l1_operation_deferred']: CYCLES,
  ['l1_operation_poll_cycle']: CYCLES,
};

/** Operator-visible lines the FPC funder writes while its balance stays below the fundable minimum. */
const EXPECTED_FUNDER_LINES: Record<string, number> = {
  ['fpc_funding_deferred']: CYCLES,
};

const FUNDER = EthAddress.random();
const EXECUTOR = EthAddress.random();
const FUNDER_BALANCE = 5n * 10n ** 17n;
const FUNDER_MINIMUM = 5n * 10n ** 18n;

const CHAIN_ID = 11_155_111n;
const ROLLUP_VERSION = 4n;
const BROADCASTER = AztecAddress.fromBigIntUnsafe(7n);
const REGISTRY = EthAddress.random();
const METADATA_REGISTRY = EthAddress.random();
const SIPA_FACTORY = EthAddress.random();
const PORTAL = EthAddress.random();
const TOKEN = EthAddress.random();
const IMPLEMENTATION = EthAddress.random();
const REGISTRATION_IMPLEMENTATION = EthAddress.random();
const POOL = EthAddress.random();
const FEE_STORE = EthAddress.random();
const RESOLVER = EthAddress.random();
const SUBSIDY_MANAGER = EthAddress.random();
const SENDER = EthAddress.random();

/** A SIPA that stays out of resolver scope, so its sweep defers on every due cycle and never settles. */
const STRANDED_SIPA = EthAddress.random();
const STRANDED_ADDRESS = STRANDED_SIPA.toString().toLowerCase();
const STRANDED_POOL = EthAddress.random();

const HEAD = 10;
const PROVEN = 4;
const BROADCAST_BLOCK = 5;
const L1_TIP = 4_321n;

const INTENT_DATA = encodeDepositIntentData(`0x${'ab'.repeat(32)}`);
const INTENT_HASH = keccak256(INTENT_DATA);

const RECOVERIES = Array.from({ length: BROADCAST_COUNT }, () => EthAddress.random());
const TX_HASHES = Array.from({ length: BROADCAST_COUNT }, () => TxHash.random());
/** The address `predictSIPA` answers for each broadcast; keyed by recovery address so it is stable across cycles. */
const PREDICTED = new Map(RECOVERIES.map(recovery => [recovery.toString().toLowerCase(), EthAddress.random()]));

async function fakeTx(recovery: EthAddress): Promise<Tx> {
  const selector = await sipaBroadcastEventSelector();
  const payload = encodeIntentPayload(INTENT_DATA, '0x');
  const { bytesLen, fields } = packIntentPayload(Buffer.from(payload.slice(2), 'hex'));
  const values = [
    selector.toField(),
    IMPLEMENTATION.toField(),
    recovery.toField(),
    POOL.toField(),
    FEE_STORE.toField(),
    new Fr(1n),
    new Fr(bytesLen),
    ...fields,
  ];
  return { publicFunctionCalldata: [{ values }] } as unknown as Tx;
}

function fakeNode(): AztecNode {
  return {
    getBlockNumber: jest.fn((status?: string) => Promise.resolve(status === 'proven' ? PROVEN : HEAD)),
    getPublicLogsByTags: jest.fn((query: { fromBlock: number; toBlock: number }) => {
      if (query.fromBlock > BROADCAST_BLOCK || query.toBlock <= BROADCAST_BLOCK) {
        return Promise.resolve([[]]);
      }
      const logs = TX_HASHES.map(txHash => ({
        logData: [Fr.random()],
        txHash,
        blockNumber: BROADCAST_BLOCK,
        blockHash: BlockHash.random(),
      }));
      return Promise.resolve([logs]);
    }),
    getTxByHash: jest.fn((txHash: TxHash) => {
      const index = TX_HASHES.findIndex(known => known.toString() === txHash.toString());
      return index < 0 ? Promise.resolve(undefined) : fakeTx(RECOVERIES[index]);
    }),
  } as unknown as AztecNode;
}

function fakePublicClient() {
  const readContract = jest.fn((args: { functionName: string; args?: unknown[] }) => {
    switch (args.functionName) {
      case 'UNDERLYING':
        return Promise.resolve(TOKEN.toString());
      case 'depositSIPAImplementation':
        return Promise.resolve(IMPLEMENTATION.toString());
      case 'registrationSIPAImplementation':
        return Promise.resolve(REGISTRATION_IMPLEMENTATION.toString());
      case 'resolverOperators':
        return Promise.resolve([
          [0n, 0n],
          `0x${'00'.repeat(32)}`,
          'https://resolver.example',
          POOL.toString(),
          FEE_STORE.toString(),
        ]);
      case 'predictSIPA': {
        const recovery = `${args.args?.[2] as string | undefined}`.toLowerCase();
        return Promise.resolve((PREDICTED.get(recovery) ?? EthAddress.ZERO).toString());
      }
      case 'balanceOf':
        return Promise.resolve(
          `${args.args?.[0] as string | undefined}`.toLowerCase() === STRANDED_ADDRESS ? 1_000n : 0n,
        );
      case 'rollupVersion':
        return Promise.resolve(Number(ROLLUP_VERSION));
      case 'swept':
        return Promise.resolve(false);
      case 'depositFee':
        return Promise.resolve(0n);
      case 'depositSubsidy':
        return Promise.resolve(0n);
      default:
        return Promise.reject(new Error(`unexpected readContract ${args.functionName}`));
    }
  });
  return {
    readContract,
    getBlockNumber: jest.fn(() => Promise.resolve(L1_TIP)),
    getBlock: jest.fn(() => Promise.resolve({ number: L1_TIP, hash: `0x${'cd'.repeat(32)}` })),
    getLogs: jest.fn(() => Promise.resolve([])),
    getContractEvents: jest.fn(() => Promise.resolve([])),
    getCode: jest.fn(() => Promise.resolve('0x')),
    estimateGas: jest.fn(() => Promise.resolve(100_000n)),
    estimateFeesPerGas: jest.fn(() => Promise.resolve({ maxFeePerGas: 10n, maxPriorityFeePerGas: 1n })),
  } as any;
}

function fakeL1TxUtils(): RelayerL1TxUtils {
  return {
    getSenderAddress: () => SENDER,
    getGasPrice: jest.fn(() => Promise.resolve({ maxFeePerGas: 10n, maxPriorityFeePerGas: 1n })),
    estimateGas: jest.fn(() => Promise.resolve(100_000n)),
    sendTransactionWithGasPrice: jest.fn(() => Promise.reject(new Error('the measurement never submits'))),
    client: {},
  } as unknown as RelayerL1TxUtils;
}

/** A funder whose quote reverts below the fundable minimum. Viem exposes the decoded custom error in the cause chain. */
function fakeFunderTxUtils(): RelayerL1TxUtils {
  const revert = Object.assign(new Error('The contract function "execute" reverted.'), {
    cause: {
      data: {
        errorName: 'FPCFunder__BalanceBelowMinimum',
        args: [FUNDER_BALANCE, FUNDER_MINIMUM],
      },
    },
  });
  return {
    getSenderAddress: () => SENDER,
    getGasPrice: jest.fn(() => Promise.resolve({ maxFeePerGas: 10n, maxPriorityFeePerGas: 1n })),
    estimateGas: jest.fn(() => Promise.resolve(100_000n)),
    sendTransactionWithGasPrice: jest.fn(() => Promise.reject(new Error('the measurement never submits'))),
    client: {
      readContract: jest.fn(() => Promise.resolve(TOKEN.toString())),
      simulateContract: jest.fn(() => Promise.reject(revert)),
    },
  } as unknown as RelayerL1TxUtils;
}

/** A node with no broadcasts, so the L1 operation measurement sees only the pending operation it seeded. */
function emptyNode(): AztecNode {
  return {
    getBlockNumber: jest.fn((status?: string) => Promise.resolve(status === 'proven' ? PROVEN : HEAD)),
    getPublicLogsByTags: jest.fn(() => Promise.resolve([[]])),
    getTxByHash: jest.fn(() => Promise.resolve(undefined)),
  } as unknown as AztecNode;
}

/** An executor whose quote always pays less than the gas it costs, so the operation defers on every due cycle. */
function unprofitableOperationTxUtils(): RelayerL1TxUtils {
  return {
    getSenderAddress: () => SENDER,
    getGasPrice: jest.fn(() => Promise.resolve({ maxFeePerGas: 10n, maxPriorityFeePerGas: 1n })),
    estimateGas: jest.fn(() => Promise.resolve(100_000n)),
    sendTransactionWithGasPrice: jest.fn(() => Promise.reject(new Error('the measurement never submits'))),
    client: { simulateContract: jest.fn(() => Promise.resolve({ result: 1n })) },
  } as unknown as RelayerL1TxUtils;
}

const CLEAN_LIST: SanctionsList = { isListed: () => false };
const IDENTITY_ORACLE = { weiToUSD: (wei: bigint) => Promise.resolve(wei) } as unknown as ChainlinkPriceOracle;

function strandedSipa(): KnownSIPA {
  return {
    registry: REGISTRY,
    sipaBroadcaster: BROADCASTER,
    l2LogId: '1:0xstranded:0',
    implementation: IMPLEMENTATION,
    intentHash: { toString: () => INTENT_HASH } as KnownSIPA['intentHash'],
    intentPayload: Buffer.from(encodeIntentPayload(INTENT_DATA, '0x').slice(2), 'hex'),
    recoveryAddress: EthAddress.random(),
    rollupVersion: ROLLUP_VERSION,
    depositPool: STRANDED_POOL,
    depositFeeStore: FEE_STORE,
    resweepable: true,
    sipa: STRANDED_SIPA,
  };
}

async function withStore(run: (store: StateStore) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'oxide-idle-logs-'));
  const store = await openSqliteStateStore(path.join(dir, 'relayer.db'), TEST_RELAYER_DEPLOYMENT);
  try {
    await run(store);
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
}

async function buildRelayer(store: StateStore, recorder: LogRecorder): Promise<DepositRelayer> {
  return await DepositRelayer.create({
    node: fakeNode(),
    publicClient: fakePublicClient(),
    l1TxUtils: fakeL1TxUtils(),
    store,
    registry: REGISTRY,
    accountMetadataRegistry: METADATA_REGISTRY,
    sipaFactory: SIPA_FACTORY,
    sipaBroadcaster: BROADCASTER,
    portal: PORTAL,
    rollupVersion: ROLLUP_VERSION,
    chainId: CHAIN_ID,
    resolverScope: 'allowlist',
    resolverAllowlist: [RESOLVER],
    depositSubmission: { rewardReceiver: undefined, minProfit: 0n, retryBackoffMs: 0, batchSize: 10 },
    depositSubsidyManager: SUBSIDY_MANAGER,
    priceOracle: IDENTITY_ORACLE,
    allowUnprofitable: false,
    sanctionsList: CLEAN_LIST,
    logger: recorder.logger('oxide-relayer:deposit-relayer'),
  });
}

async function writeArtifact(name: string, body: unknown): Promise<void> {
  const dir = path.join(process.cwd(), 'test-artifacts');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, name), `${JSON.stringify(body, null, 2)}\n`);
}

describe('idle-cycle logging', () => {
  it('counts the operator-visible lines an idle deposit cycle writes', async () => {
    await withStore(async store => {
      await store.upsertKnownSIPA(strandedSipa());
      await store.upsertPendingSIPASweep({ sipa: STRANDED_SIPA, token: TOKEN });

      const recorder = new LogRecorder();
      const relayer = await buildRelayer(store, recorder);

      await relayer.runOnce();
      recorder.clear();
      for (let cycle = 0; cycle < CYCLES; cycle++) {
        await relayer.runOnce();
      }

      const byEvent = recorder.countByEvent(OPERATOR_LEVELS);
      await writeArtifact('idle-cycle-logging.json', {
        cycles: CYCLES,
        broadcastsInUnprovenWindow: BROADCAST_COUNT,
        deferredSweeps: 1,
        operatorLines: recorder.count(OPERATOR_LEVELS),
        byEvent,
      });

      expect(byEvent).toEqual(EXPECTED_DEPOSIT_LINES);
    });
  });

  it('counts the operator-visible lines an idle L1 operation cycle writes', async () => {
    await withStore(async store => {
      await store.upsertPendingL1Operation({
        operationId: `0x${'ee'.repeat(32)}`,
        sipaBroadcaster: BROADCASTER,
        l2TxHash: '0xoperation',
        l2BlockNumber: 1n,
        target: EthAddress.random(),
        payoutToken: TOKEN,
        calldata: Buffer.from('00', 'hex'),
        status: 'pending',
        attempts: 0,
      });

      const recorder = new LogRecorder();
      const relayer = L1OperationRelayer.create({
        node: emptyNode(),
        store,
        sipaBroadcaster: BROADCASTER,
        rollupVersion: ROLLUP_VERSION,
        l1OperationsSubmission: { retryBackoffMs: 0, maxRetries: 100 },
        executor: EXECUTOR,
        l1TxUtils: unprofitableOperationTxUtils(),
        priceOracle: IDENTITY_ORACLE,
        logger: recorder.logger('oxide-relayer:l1-operation-relayer'),
      });

      await relayer.runOnce();
      recorder.clear();
      for (let cycle = 0; cycle < CYCLES; cycle++) {
        await relayer.runOnce();
      }

      const byEvent = recorder.countByEvent(OPERATOR_LEVELS);
      await writeArtifact('idle-cycle-logging-l1-operations.json', {
        cycles: CYCLES,
        pendingOperations: 1,
        operatorLines: recorder.count(OPERATOR_LEVELS),
        byEvent,
      });

      expect(byEvent).toEqual(EXPECTED_L1_OPERATION_LINES);
    });
  });

  it('counts the operator-visible lines an idle FPC funder cycle writes', async () => {
    const recorder = new LogRecorder();
    const caller = FpcFunderCaller.create({
      fpcFunder: FUNDER,
      executor: EXECUTOR,
      l1TxUtils: fakeFunderTxUtils(),
      priceOracle: IDENTITY_ORACLE,
      allowUnprofitable: false,
      logger: recorder.logger('oxide-relayer:fpc-funder-caller'),
    });

    await caller.runOnce();
    recorder.clear();
    for (let cycle = 0; cycle < CYCLES; cycle++) {
      await caller.runOnce();
    }

    const byEvent = recorder.countByEvent(OPERATOR_LEVELS);
    await writeArtifact('idle-cycle-logging-funder.json', {
      cycles: CYCLES,
      balance: FUNDER_BALANCE.toString(),
      minimum: FUNDER_MINIMUM.toString(),
      operatorLines: recorder.count(OPERATOR_LEVELS),
      byEvent,
    });

    expect(byEvent).toEqual(EXPECTED_FUNDER_LINES);
  });
});
