import { BlockNumber } from '@aztec-labs/foundation/branded-types';
import { createLogger } from '@aztec-labs/foundation/log';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { type LogResult, queryAllPublicLogsByTags } from '@aztec-labs/stdlib/logs';
import type { Tx } from '@aztec-labs/stdlib/tx';

import {
  type BroadcastL1Operation,
  extractL1Operations,
  l1OperationEventSelector,
  l1OperationLogTag,
} from '@oxide/oxide-lib/l1_operation_calldata.js';

import { type NodesByLabel, type ObserverNode, readBlock } from './aztec_node.js';
import type { Deadline } from './checks.js';
import type { Deployment, DeploymentManifest } from './deployment_manifest.js';

const log = createLogger('oxide:l1-observer:broadcast-scan');

export type OperationExtractor = (tx: Tx, broadcaster: AztecAddress) => Promise<BroadcastL1Operation[]>;

export interface BroadcastCursor {
  cursorByBroadcaster: Record<string, number>;
  processedTxs: Record<string, number>;
}

export interface BroadcastTarget<E> {
  broadcaster: AztecAddress;
  node: ObserverNode;
  entries: E[];
}

export interface ScannedOperation {
  operation: BroadcastL1Operation;
  l2TxHash: string;
  l2BlockNumber: number;
  broadcastAt: number;
}

export type OperationVisitor = (scanned: ScannedOperation) => Promise<void>;

export interface ScanHandlers {
  extract: OperationExtractor;
  visit: OperationVisitor;
  seedLookbackBlocks?: number;
  deadline?: Deadline;
}

interface Scan extends ScanHandlers {
  target: BroadcastTarget<unknown>;
  proven: number;
}

export function broadcastTargets<E extends { label: string }>(
  manifest: DeploymentManifest,
  nodes: NodesByLabel,
  entryOf: (deployment: Deployment & { l2Broadcaster: string }) => E | undefined,
): BroadcastTarget<E>[] {
  const targets: BroadcastTarget<E>[] = [];
  for (const deployment of manifest.deployments) {
    const { l2Broadcaster } = deployment;
    if (l2Broadcaster === undefined) {
      log.info(`entry ${deployment.label} has no l2Broadcaster; the broadcast checks skip it`);
      continue;
    }
    const node = nodes.get(deployment.label);
    const entry = entryOf({ ...deployment, l2Broadcaster });
    if (entry === undefined || node === undefined) {
      continue;
    }
    const broadcaster = AztecAddress.fromStringUnsafe(l2Broadcaster);
    const target = targets.find(candidate => candidate.broadcaster.equals(broadcaster));
    if (target === undefined) {
      targets.push({ broadcaster, node, entries: [entry] });
    } else {
      target.entries.push(entry);
    }
  }
  return targets;
}

export function labelsOf(targets: BroadcastTarget<{ label: string }>[]): string[] {
  return [...new Set(targets.flatMap(target => target.entries.map(entry => entry.label)))];
}

export async function extractBroadcastOperations(tx: Tx, broadcaster: AztecAddress): Promise<BroadcastL1Operation[]> {
  return extractL1Operations(tx, await l1OperationEventSelector(), broadcaster);
}

export async function scanBroadcasts(
  target: BroadcastTarget<unknown>,
  cursor: BroadcastCursor,
  handlers: ScanHandlers,
): Promise<void> {
  const { node, broadcaster } = target;
  const key = broadcaster.toString();
  const [head, proven] = (await Promise.all([readBlock(node, 'proposed'), readBlock(node, 'proven')])).map(
    block => block.blockNumber,
  );
  const scan: Scan = { target, ...handlers, proven };
  const seed = Math.max(Math.min(proven, head) - (handlers.seedLookbackBlocks ?? 0), 0);
  const fromBlock = (cursor.cursorByBroadcaster[key] ?? seed) + 1;
  let scanned = Math.min(proven, head);
  if (head >= fromBlock) {
    const [logs] = await queryAllPublicLogsByTags(node, {
      contractAddress: broadcaster,
      tags: [await l1OperationLogTag()],
      fromBlock: BlockNumber(fromBlock),
      toBlock: BlockNumber(head + 1),
    });
    scanned = Math.min(scanned, await visitUntilDeadline(scan, logs, cursor));
  }
  cursor.cursorByBroadcaster[key] = scanned;
}

async function visitUntilDeadline(scan: Scan, logs: LogResult[], cursor: BroadcastCursor): Promise<number> {
  for (const [index, entry] of logs.entries()) {
    if (scan.deadline?.stopScan) {
      log.warn(`broadcast scan of ${scan.target.broadcaster} stopped at the scan deadline; the next run continues`, {
        event: 'broadcast_scan_stopped',
        l2BlockNumber: entry.blockNumber,
      });
      return Math.min(...logs.slice(index).map(remaining => remaining.blockNumber - 1));
    }
    await visitBroadcast(scan, entry, cursor);
  }
  return Number.MAX_SAFE_INTEGER;
}

async function visitBroadcast(scan: Scan, entry: LogResult, cursor: BroadcastCursor): Promise<void> {
  const l2TxHash = entry.txHash.toString();
  const { broadcaster, node } = scan.target;
  const key = processedKey(broadcaster.toString(), l2TxHash);
  if (cursor.processedTxs[key] !== undefined || cursor.processedTxs[l2TxHash] !== undefined) {
    return;
  }
  const tx = await node.getTxByHash(entry.txHash);
  if (tx === undefined && entry.blockNumber > scan.proven) {
    log.info(`broadcast tx ${l2TxHash} is not available yet; the next run reads it again`);
    return;
  }
  if (tx === undefined) {
    log.warn('broadcast tx no longer held by the node; its L1 operations are unrecoverable', {
      event: 'l1_operation_tx_unavailable',
      l2TxHash,
      l2BlockNumber: entry.blockNumber,
    });
  } else {
    const broadcastAt = Number(entry.blockTimestamp);
    for (const operation of await scan.extract(tx, broadcaster)) {
      await scan.visit({ operation, l2TxHash, l2BlockNumber: entry.blockNumber, broadcastAt });
    }
  }
  cursor.processedTxs[key] = entry.blockNumber;
}

function processedKey(broadcaster: string, l2TxHash: string): string {
  return `${broadcaster}:${l2TxHash}`;
}

export function manifestBroadcasters(manifest: DeploymentManifest): Set<string> {
  return new Set(
    manifest.deployments.flatMap(({ l2Broadcaster }) =>
      l2Broadcaster === undefined ? [] : [AztecAddress.fromStringUnsafe(l2Broadcaster).toString()],
    ),
  );
}

export function pruneProcessedTxs(cursor: BroadcastCursor, broadcasters: Set<string>): void {
  for (const broadcaster of Object.keys(cursor.cursorByBroadcaster)) {
    if (!broadcasters.has(broadcaster)) {
      delete cursor.cursorByBroadcaster[broadcaster];
    }
  }
  const legacyFloor = Math.min(...Object.values(cursor.cursorByBroadcaster));
  for (const [key, blockNumber] of Object.entries(cursor.processedTxs)) {
    if (blockNumber <= floorOf(cursor, broadcasters, key) || (!key.includes(':') && blockNumber <= legacyFloor)) {
      delete cursor.processedTxs[key];
    }
  }
}

function floorOf(cursor: BroadcastCursor, broadcasters: Set<string>, key: string): number {
  const [broadcaster] = key.split(':');
  if (!key.includes(':')) {
    return -Infinity;
  }
  return broadcasters.has(broadcaster) ? (cursor.cursorByBroadcaster[broadcaster] ?? -Infinity) : Infinity;
}
