import { EthAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import type { AztecNode } from '@aztec-labs/aztec.js/node';
import type { Logger } from '@aztec-labs/foundation/log';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { BlockHash } from '@aztec-labs/stdlib/block';
import { TxEffect, type TxHash } from '@aztec-labs/stdlib/tx';

import { OperationExecutorAbi } from '@oxide/l1-contracts';
import { L1OperationCondition, computeL1OperationId } from '@oxide/oxide-lib/l1_operation_calldata.js';
import type { PortalDomain } from '@oxide/oxide-lib/types.js';
import { encodeFinalizationData } from '@oxide/oxide-lib/withdrawal_finalization_data.js';

import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  BaseError,
  type Hex,
  InternalRpcError,
  type PublicClient,
  type TransactionReceipt,
  type TransactionRequestEIP1559,
  createPublicClient,
  custom,
  decodeFunctionData,
  parseAbi,
} from 'viem';

import type { SentL1Tx } from '../l1/l1_tx_queue.js';
import { fixedPriceOracle } from '../price_oracle/fixed_price_oracle.js';
import { openSqliteStateStore } from '../state/sqlite_store.js';
import { TEST_RELAYER_DEPLOYMENT } from '../state/test_fixtures.js';
import type { StateStore } from '../state/types.js';
import { initiationFixture, plainWithdrawalFinalizationData } from './initiation_fixture.js';
import type { RoutedDeployment } from './l1_operation_router.js';

/** The `withdraw` call that the completion builds. The enclave and the Outbox witness are not under test. */
const COMPLETED_CALLDATA = '0xc0ffee' as Hex;
jest.unstable_mockModule('@oxide/oxide-client/atlatl/withdrawal_finalization.js', () => ({
  buildWithdrawalFinalizationCalldata: () => Promise.resolve(COMPLETED_CALLDATA),
}));
jest.unstable_mockModule('@oxide/oxide-client/archive_ref.js', () => ({
  resolveTxCheckpointArchive: () => Promise.resolve(Fr.random()),
}));
const { L1OperationRelayer } = await import('./l1_operation_relayer.js');
const { L1OperationRouter } = await import('./l1_operation_router.js');
const { SharedBroadcastReads } = await import('./shared_broadcast_reads.js');
const { WithdrawalCompletion } = await import('./withdrawal_completion.js');

const SENDER = EthAddress.random();
const EXECUTOR = EthAddress.random();
const PAYOUT_TOKEN = EthAddress.random();
/** A contract that forwards the withdrawal to the Portal, such as a withdrawal subsidy. */
const FORWARDER = EthAddress.random();
const PORTAL_GETTER = parseAbi(['function PORTAL() view returns (address)']);

const HEAD = 10;
const PROVEN = 4;
/** The L2 block of the initiation tx. It is above the proven tip, so a worker with a new store reads it. */
const BROADCAST_BLOCK = 5;

const quietLog = { info: () => {}, warn: () => {} } as unknown as Logger;

/** A Portal of the deployment. Each Portal has its own L2 token, and all of them share the Broadcaster. */
async function portalDomain(): Promise<PortalDomain> {
  return {
    l1Portal: EthAddress.random(),
    l2Token: await AztecAddress.random(),
    teeRegistry: EthAddress.random(),
    rollupVersion: 4n,
    l1ChainId: 1n,
  };
}

/**
 * An L1 client that quotes a payout above the gas cost for each operation. Each contract read fails in the RPC with an
 * internal error (-32603). The error comes from viem, so it has the shape that a relayer gets.
 */
function l1Client(): PublicClient {
  const failingRpc = createPublicClient({
    transport: custom(
      { request: () => Promise.reject(Object.assign(new Error('upstream internal error'), { code: -32603 })) },
      { retryCount: 0 },
    ),
  });
  return {
    getBlock: () => Promise.resolve({ number: 10n, gasLimit: 30_000_000n, baseFeePerGas: 0n }),
    estimateMaxPriorityFeePerGas: () => Promise.resolve(1n),
    simulateBlocks: () => Promise.resolve([{ calls: [{ status: 'success', result: 500_000n, gasUsed: 100_000n }] }]),
    readContract: (args: Parameters<PublicClient['readContract']>[0]) => failingRpc.readContract(args),
  } as unknown as PublicClient;
}

/** An L1 tx queue that records each sent transaction and reports it as mined. */
function recordingTxQueue() {
  const sendTransaction = jest.fn((_request: TransactionRequestEIP1559): Promise<SentL1Tx> => {
    const receipt = { status: 'success', gasUsed: 50_000n, effectiveGasPrice: 1n } as unknown as TransactionReceipt;
    return Promise.resolve({ txHash: `0x${'01'.repeat(32)}`, nonce: 0, settled: Promise.resolve(receipt) });
  });
  const l1TxQueue: Parameters<typeof L1OperationRelayer.create>[0]['l1TxQueue'] = {
    address: SENDER.toString(),
    enqueue: submit => submit(sendTransaction),
    maxFeePerGasCap: undefined,
  };
  return { l1TxQueue, sendTransaction };
}

describe('a withdrawal finalization on a Broadcaster that two Portals share', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) {
      await cleanup();
    }
  });

  async function openStore(): Promise<StateStore> {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'oxide-relayer-withdrawal-routing-'));
    const store = await openSqliteStateStore(path.join(dir, 'state.sqlite3'), TEST_RELAYER_DEPLOYMENT);
    cleanups.push(async () => {
      await store.close();
      await rm(dir, { recursive: true, force: true });
    });
    return store;
  }

  /**
   * The workers of two Portals on one Broadcaster, as `runRelayer` starts them: they share the reads of the broadcast
   * txs. The initiation tx sent one withdrawal to the Portal of `named`, and broadcast its finalization request with
   * `FORWARDER` as the target. A test changes `serves` between polls to change what the Aztec node serves.
   * `maxKeptFields` is the limit of the shared reads. The default is the limit of a relayer.
   */
  async function sharedBroadcaster(maxKeptFields?: number) {
    const [otherPortal, namedPortal] = [await portalDomain(), await portalDomain()];
    const withdrawal = plainWithdrawalFinalizationData(EthAddress.random());
    const initiation = await initiationFixture(namedPortal, [withdrawal], [withdrawal], {
      target: FORWARDER,
      payoutToken: PAYOUT_TOKEN,
    });
    const serves = {
      /** `unattested` is a tx effect that has no withdrawal attestation, as for a tx that reverted. */
      txEffect: 'served' as 'served' | 'missing' | 'rejected' | 'unattested',
      broadcastTx: 'served' as 'served' | 'missing' | 'rejected',
      proven: PROVEN,
      /** The block that has the initiation tx. */
      block: { number: BROADCAST_BLOCK, hash: BlockHash.ZERO },
    };
    const node = {
      getTxByHash: jest.fn((hash: TxHash) => {
        if (serves.broadcastTx === 'rejected') {
          throw new Error('node unavailable');
        }
        return serves.broadcastTx === 'served' ? initiation.node.getTxByHash(hash) : undefined;
      }),
      getTxEffect: jest.fn(async (hash: TxHash) => {
        if (serves.txEffect === 'rejected') {
          throw new Error('node unavailable');
        }
        const served = serves.txEffect === 'missing' ? undefined : await initiation.node.getTxEffect(hash);
        if (!served) {
          return undefined;
        }
        const unattested = TxEffect.empty();
        unattested.txHash = hash;
        const data = serves.txEffect === 'unattested' ? unattested : served.data;
        return { ...served, data, l2BlockHash: serves.block.hash };
      }),
      getBlockNumber: (status?: string) => Promise.resolve(status === 'proven' ? serves.proven : HEAD),
      getPublicLogsByTags: (query: { fromBlock: number; toBlock: number }) => {
        const inRange = query.fromBlock <= serves.block.number && query.toBlock > serves.block.number;
        // The log names the block of the tx effect that the node serves.
        const log = {
          logData: [Fr.random()],
          txHash: initiation.txHash,
          blockNumber: serves.block.number,
          blockHash: serves.block.hash,
        };
        return Promise.resolve([inRange ? [log] : []]);
      },
      getTxReceipt: () => Promise.resolve({ blockNumber: BROADCAST_BLOCK, blockHash: BlockHash.random() }),
      getL2ToL1MembershipWitness: () => Promise.resolve({}),
    };
    const l1 = l1Client();
    const router = new L1OperationRouter(quietLog);
    const broadcastReads = new SharedBroadcastReads(node as unknown as AztecNode, maxKeptFields);

    const startWorker = async (label: string, domain: PortalDomain) => {
      const store = await openStore();
      const deployment: RoutedDeployment = {
        label,
        publicConfig: { portal: domain.l1Portal, token: PAYOUT_TOKEN, broadcaster: initiation.broadcaster },
      };
      const portal = { address: domain.l1Portal, getPortalDomain: () => Promise.resolve(domain) };
      const { l1TxQueue, sendTransaction } = recordingTxQueue();
      const relayer = L1OperationRelayer.create({
        node: node as unknown as AztecNode,
        publicClient: l1,
        store,
        broadcaster: initiation.broadcaster,
        ownership: router.ownershipFor(deployment),
        payoutTokens: { accepts: token => token.equals(PAYOUT_TOKEN) },
        broadcastReads,
        watchedTokens: () => [],
        l1OperationsSubmission: { retryBackoffMs: 0, maxPendingAgeMs: 48 * 60 * 60_000 },
        executor: EXECUTOR,
        executorVersion: 'gas-to-cover',
        l1TxQueue,
        sanctionsList: { isListed: () => false },
        withdrawalCompletion: new WithdrawalCompletion(node as any, portal as any, domain.l2Token, {} as any, EXECUTOR),
        priceOracle: fixedPriceOracle(),
      });
      router.addWorker(deployment);
      router.attachStore(deployment, store);
      return { relayer, store, sendTransaction };
    };

    const other = await startWorker('other', otherPortal);
    const named = await startWorker('named', namedPortal);
    const operationId = computeL1OperationId(
      {
        target: FORWARDER,
        payoutToken: PAYOUT_TOKEN,
        calldata: encodeFinalizationData(withdrawal),
        condition: L1OperationCondition.messageInOutbox(),
      },
      initiation.txHash,
    );
    return { other, named, operationId, l1, serves, node };
  }

  it('is sent by the worker of the Portal that its message names, when the PORTAL() read of its target fails in the RPC', async () => {
    const { other, named, operationId, l1 } = await sharedBroadcaster();
    const read = l1.readContract({ address: FORWARDER.toString(), abi: PORTAL_GETTER, functionName: 'PORTAL' });
    const failure = await read.then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(BaseError);
    expect((failure as BaseError).walk(cause => cause instanceof InternalRpcError)).toBeInstanceOf(InternalRpcError);

    await other.relayer.runOnce();
    await named.relayer.runOnce();

    expect(named.sendTransaction).toHaveBeenCalledTimes(1);
    const [request] = named.sendTransaction.mock.calls[0];
    expect(request.to).toBe(EXECUTOR.toString());
    const { args } = decodeFunctionData({ abi: OperationExecutorAbi, data: request.data as Hex });
    expect(args.slice(0, 2)).toEqual([FORWARDER.toChecksumString(), COMPLETED_CALLDATA]);
    await expect(named.store.getPendingL1Operation(operationId)).resolves.toMatchObject({ status: 'executed' });

    expect(other.sendTransaction).not.toHaveBeenCalled();
    await expect(other.store.getPendingL1Operation(operationId)).resolves.toBeUndefined();
  });

  it('is fetched once and its tx effect is read once by the syncers of the two workers, on each scan', async () => {
    const { other, named, node } = await sharedBroadcaster();
    await other.relayer.runOnce();
    await named.relayer.runOnce();
    expect(named.sendTransaction).toHaveBeenCalledTimes(1);
    // The other worker has no row for the tx, so it scans the broadcast again.
    await other.relayer.runOnce();

    expect(node.getTxByHash).toHaveBeenCalledTimes(1);
    // One read for the syncers, and one for the Outbox check of the named worker.
    expect(node.getTxEffect).toHaveBeenCalledTimes(2);
  });

  it('is fetched once when the two workers scan at the same time', async () => {
    const { other, named, node } = await sharedBroadcaster();
    await Promise.all([other.relayer.runOnce(), named.relayer.runOnce()]);

    expect(named.sendTransaction).toHaveBeenCalledTimes(1);
    expect(node.getTxByHash).toHaveBeenCalledTimes(1);
  });

  it('is sent by its worker when the shared reads are over their limit, and then each scan fetches it', async () => {
    // The public calls of a withdrawal broadcast have more than 50 fields, so the reads forget them when they get them.
    const { other, named, node } = await sharedBroadcaster(50);
    await other.relayer.runOnce();
    await named.relayer.runOnce();
    await other.relayer.runOnce();

    expect(named.sendTransaction).toHaveBeenCalledTimes(1);
    expect(other.sendTransaction).not.toHaveBeenCalled();
    // The two scans of the other worker and the scan of the named worker.
    expect(node.getTxByHash).toHaveBeenCalledTimes(3);
  });

  it('is sent by its worker when a later block includes the tx again with another tx effect', async () => {
    const { other, named, operationId, serves, node } = await sharedBroadcaster();
    // The tx effect of the first block has no withdrawal attestation, so each worker leaves the request.
    serves.txEffect = 'unattested';
    await other.relayer.runOnce();
    await named.relayer.runOnce();
    await expect(named.store.getPendingL1Operation(operationId)).resolves.toBeUndefined();

    Object.assign(serves, { txEffect: 'served', block: { number: BROADCAST_BLOCK + 1, hash: BlockHash.random() } });
    await other.relayer.runOnce();
    await named.relayer.runOnce();

    expect(named.sendTransaction).toHaveBeenCalledTimes(1);
    expect(other.sendTransaction).not.toHaveBeenCalled();
    // The tx hash names the tx, so the workers fetch it once. They read the tx effect of each block.
    expect(node.getTxByHash).toHaveBeenCalledTimes(1);
  });

  it.each(['missing', 'rejected'] as const)(
    'is kept while the tx-effect read is %s, and is sent on a later poll by the worker of the Portal that its message names',
    async txEffect => {
      const { other, named, operationId, serves } = await sharedBroadcaster();
      serves.txEffect = txEffect;
      await other.relayer.runOnce();
      await named.relayer.runOnce();
      // No worker can read the withdrawal message yet, so each worker keeps the request.
      for (const worker of [other, named]) {
        expect(worker.sendTransaction).not.toHaveBeenCalled();
        await expect(worker.store.getPendingL1Operation(operationId)).resolves.toMatchObject({ status: 'waiting' });
      }

      // Before the next poll the broadcast is proven and the node prunes its payload. The stored request needs neither.
      Object.assign(serves, { txEffect: 'served', broadcastTx: 'missing', proven: HEAD });
      await other.relayer.runOnce();
      await named.relayer.runOnce();

      expect(named.sendTransaction).toHaveBeenCalledTimes(1);
      await expect(named.store.getPendingL1Operation(operationId)).resolves.toMatchObject({ status: 'executed' });
      expect(other.sendTransaction).not.toHaveBeenCalled();
      await expect(other.store.getPendingL1Operation(operationId)).resolves.toMatchObject({ status: 'dropped' });
    },
  );

  it.each(['missing', 'rejected'] as const)(
    'is sent by its worker on a later poll, when the fetch of the broadcast tx is %s on the first poll',
    async broadcastTx => {
      const { other, named, operationId, serves } = await sharedBroadcaster();
      serves.broadcastTx = broadcastTx;
      for (const worker of [other, named]) {
        // A missing tx gives the worker no request, and a failed fetch fails the poll.
        await worker.relayer.runOnce().catch(() => undefined);
        await expect(worker.store.getPendingL1Operation(operationId)).resolves.toBeUndefined();
      }

      serves.broadcastTx = 'served';
      await other.relayer.runOnce();
      await named.relayer.runOnce();

      expect(named.sendTransaction).toHaveBeenCalledTimes(1);
      await expect(named.store.getPendingL1Operation(operationId)).resolves.toMatchObject({ status: 'executed' });
      expect(other.sendTransaction).not.toHaveBeenCalled();
    },
  );
});
