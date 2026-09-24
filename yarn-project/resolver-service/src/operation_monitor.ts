import type { createLogger } from '@aztec/foundation/log';
import { TxHash } from '@aztec/stdlib/tx';

import {
  type BroadcastL1Operation,
  L1OperationConditionKind,
  computeL1OperationId,
} from '@oxide/oxide-lib/l1_operation_calldata.js';
import type { MonitoredOperation, MonitoredOperationKind } from '@oxide/watcher-lib/sqlite_operation_store.js';

import type { ResolverTelemetry } from './resolver_telemetry.js';

/** Most L2 blocks one broadcaster scan covers per cycle, so one cycle stays short after a long outage. */
const MAX_L2_BLOCKS_PER_CYCLE = 500;

/** An unverified record stays reported for this long, then expires. It can never settle by itself. */
const UNVERIFIED_REPORT_SECONDS = 24 * 60 * 60;

/** Settled records are kept this long for diagnosis. */
const SETTLED_RETENTION_SECONDS = 7 * 24 * 60 * 60;

export const MONITORED_KINDS: readonly MonitoredOperationKind[] = ['withdrawal', 'swap', 'unverified'];

/** One manifest deployment whose Broadcaster the monitor scans. */
export interface MonitoredDeployment {
  portal: string;
  l2Broadcaster: string;
  l2Token: string;
  rollupVersion: bigint;
  chainId: bigint;
  swapEscrowFactory?: string;
}

export interface OperationStore {
  getCursor(broadcaster: string): Promise<number | undefined>;
  setCursor(broadcaster: string, blockNumber: number): Promise<void>;
  insert(operations: MonitoredOperation[]): Promise<void>;
  listOpen(): Promise<MonitoredOperation[]>;
  markSettled(operationId: string, settledAt: number): Promise<void>;
  pruneSettledBefore(before: number): Promise<number>;
}

/** The L2 reads the monitor needs. */
export interface L2Reader {
  head(): Promise<number>;
  provenBlock(): Promise<number>;
  /** Hashes of the txs that emitted `L1Operation` from `broadcaster` in the inclusive block range. */
  broadcastTxs(broadcaster: string, fromBlock: number, toBlock: number): Promise<string[]>;
  /** The operations a tx broadcast, or undefined when the node no longer holds the tx. */
  operations(txHash: string): Promise<BroadcastL1Operation[] | undefined>;
  /** The L2-to-L1 withdrawal message hashes a burn tx published for `deployment`'s token. */
  withdrawalMessageHashes(txHash: string, deployment: MonitoredDeployment): Promise<string[]>;
}

/** The L1 reads the monitor needs. Settlement checks read up to the finalized block, so a reorg cannot fake one. */
export interface L1Reader {
  headBlock(): Promise<number>;
  finalizedBlock(): Promise<number>;
  withdrawalConsumed(portal: string, messageHash: string, fromBlock: number, toBlock: number): Promise<boolean>;
  swapSettled(factory: string, escrow: string, fromBlock: number, toBlock: number): Promise<boolean>;
}

export interface OperationMonitorDeps {
  store: OperationStore;
  readDeployments: () => Promise<MonitoredDeployment[]>;
  l2: L2Reader;
  l1: L1Reader;
  nowSeconds: () => number;
  telemetry?: ResolverTelemetry;
  log: ReturnType<typeof createLogger>;
}

/**
 * Records every withdrawal and swap L1 operation that a manifest Broadcaster publishes on L2, and tracks it until L1
 * shows that it settled. A withdrawal settles when the L1 Outbox consumes its message. A swap settles when its escrow
 * is executed or recovered. The monitor runs in its own loop, so a slow node or RPC cannot delay the SIPA watcher.
 */
export class OperationMonitor {
  constructor(private readonly deps: OperationMonitorDeps) {}

  async runOnce(): Promise<void> {
    const { l1, readDeployments } = this.deps;
    const [deployments, l1Head] = await Promise.all([readDeployments(), l1.headBlock()]);
    for (const deployment of deployments) {
      await this.#discover(deployment, l1Head);
    }
    await this.#settle(await l1.finalizedBlock());
    await this.#report();
    this.deps.telemetry?.operationMonitorRan();
  }

  async #discover(deployment: MonitoredDeployment, l1Head: number): Promise<void> {
    const { store, l2 } = this.deps;
    const head = await l2.head();
    const cursor = (await store.getCursor(deployment.l2Broadcaster)) ?? Math.min(await l2.provenBlock(), head);
    const fromBlock = cursor + 1;
    const toBlock = Math.min(head, cursor + MAX_L2_BLOCKS_PER_CYCLE);
    if (fromBlock > toBlock) {
      return;
    }
    const txs = await l2.broadcastTxs(deployment.l2Broadcaster, fromBlock, toBlock);
    for (const txHash of txs) {
      await store.insert(await this.#record(txHash, deployment, l1Head));
    }
    await store.setCursor(deployment.l2Broadcaster, toBlock);
  }

  async #record(txHash: string, deployment: MonitoredDeployment, l1Head: number): Promise<MonitoredOperation[]> {
    const { l2, log } = this.deps;
    const base = {
      portal: deployment.portal,
      l2TxHash: txHash,
      firstSeenAt: this.deps.nowSeconds(),
      firstSeenBlock: l1Head,
    };
    const operations = await l2.operations(txHash);
    if (operations === undefined) {
      log.warn(`L1 operation tx ${txHash} is no longer held by the node; its operations cannot be tracked`);
      return [{ ...base, operationId: `unavailable:${txHash}`, kind: 'unverified' }];
    }
    const records: MonitoredOperation[] = [];
    for (const operation of operations) {
      const operationId = computeL1OperationId(operation, TxHash.fromString(txHash));
      const record = await this.#classify(operation, deployment, txHash);
      if (record) {
        records.push({ ...base, operationId, ...record });
      }
    }
    return records;
  }

  async #classify(
    operation: BroadcastL1Operation,
    deployment: MonitoredDeployment,
    txHash: string,
  ): Promise<Pick<MonitoredOperation, 'kind' | 'messageHash' | 'escrow' | 'factory'> | undefined> {
    const { kind, recipient } = operation.condition;
    if (kind === L1OperationConditionKind.MessageInOutbox) {
      const hashes = await this.deps.l2.withdrawalMessageHashes(txHash, deployment).catch(() => []);
      return hashes.length === 1 ? { kind: 'withdrawal', messageHash: hashes[0] } : { kind: 'unverified' };
    }
    const factory = deployment.swapEscrowFactory;
    if (
      kind === L1OperationConditionKind.Balance &&
      factory &&
      operation.target.toString().toLowerCase() === factory.toLowerCase()
    ) {
      return { kind: 'swap', escrow: recipient.toString(), factory };
    }
    return undefined;
  }

  async #settle(finalizedBlock: number): Promise<void> {
    const { store, log } = this.deps;
    const now = this.deps.nowSeconds();
    for (const operation of await store.listOpen()) {
      const settled = await this.#isSettled(operation, finalizedBlock).catch((error: unknown) => {
        log.warn(`settlement check failed for L1 operation ${operation.operationId}: ${String(error)}`);
        return false;
      });
      if (settled) {
        await store.markSettled(operation.operationId, now);
        log.info(`L1 operation ${operation.operationId} (${operation.kind}, l2 tx ${operation.l2TxHash}) settled`);
      }
    }
    await store.pruneSettledBefore(now - SETTLED_RETENTION_SECONDS);
  }

  #isSettled(operation: MonitoredOperation, finalizedBlock: number): Promise<boolean> {
    const { l1 } = this.deps;
    if (operation.kind === 'withdrawal' && operation.messageHash) {
      return l1.withdrawalConsumed(operation.portal, operation.messageHash, operation.firstSeenBlock, finalizedBlock);
    }
    if (operation.kind === 'swap' && operation.factory && operation.escrow) {
      return l1.swapSettled(operation.factory, operation.escrow, operation.firstSeenBlock, finalizedBlock);
    }
    return Promise.resolve(this.deps.nowSeconds() - operation.firstSeenAt > UNVERIFIED_REPORT_SECONDS);
  }

  async #report(): Promise<void> {
    const now = this.deps.nowSeconds();
    const open = await this.deps.store.listOpen();
    const byKind = Object.fromEntries(
      MONITORED_KINDS.map(kind => {
        const matching = open.filter(operation => operation.kind === kind);
        const oldest = matching.reduce((min, operation) => Math.min(min, operation.firstSeenAt), now);
        return [kind, { count: matching.length, oldestAgeSeconds: now - oldest }];
      }),
    ) as Record<MonitoredOperationKind, { count: number; oldestAgeSeconds: number }>;
    this.deps.telemetry?.openL1Operations(byKind);
  }
}
