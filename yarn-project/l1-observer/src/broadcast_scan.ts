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
  if (head >= fromBlock) {
    const [logs] = await queryAllPublicLogsByTags(node, {
      contractAddress: broadcaster,
      tags: [await l1OperationLogTag()],
      fromBlock: BlockNumber(fromBlock),
      toBlock: BlockNumber(head + 1),
    });
    for (const entry of logs) {
      await visitBroadcast(scan, entry, cursor);
    }
  }
  cursor.cursorByBroadcaster[key] = Math.min(proven, head);
}

async function visitBroadcast(scan: Scan, entry: LogResult, cursor: BroadcastCursor): Promise<void> {
  const l2TxHash = entry.txHash.toString();
  if (cursor.processedTxs[l2TxHash] !== undefined) {
    return;
  }
  const { broadcaster, node } = scan.target;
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
  cursor.processedTxs[l2TxHash] = entry.blockNumber;
}

export function pruneProcessedTxs(cursor: BroadcastCursor): void {
  const cursors = Object.values(cursor.cursorByBroadcaster);
  if (cursors.length === 0) {
    return;
  }
  const floor = Math.min(...cursors);
  for (const [l2TxHash, blockNumber] of Object.entries(cursor.processedTxs)) {
    if (blockNumber <= floor) {
      delete cursor.processedTxs[l2TxHash];
    }
  }
}
