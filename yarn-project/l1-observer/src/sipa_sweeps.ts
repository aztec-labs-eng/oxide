import { BlockNumber } from '@aztec/foundation/branded-types';
import { createLogger } from '@aztec/foundation/log';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { type LogResult, type Tag, queryAllPublicLogsByTags } from '@aztec/stdlib/logs';
import type { Tx } from '@aztec/stdlib/tx';

import { decodeSipaSweepOperation } from '@oxide/l1-contracts/sipa_sweep_operation.js';
import {
  type BroadcastL1Operation,
  L1OperationConditionKind,
  extractL1Operations,
  l1OperationEventSelector,
  l1OperationLogTag,
} from '@oxide/oxide-lib/l1_operation_calldata.js';

import { type PublicClient, erc20Abi } from 'viem';

import type { NodesByLabel, ObserverNode } from './aztec_node.js';
import { type CheckResult, type LabelFailure, labelFailure } from './checks.js';
import type { DeploymentManifest } from './deployment_manifest.js';
import type { SipaSweepRow, SipaSweepState, SipaSweepStore } from './sipa_sweep_store.js';

const log = createLogger('oxide:l1-observer:sipa-sweeps');

export interface SipaSweepCheckConfig {
  stuckAfterSeconds: number;
  rowTtlSeconds: number;
}

export interface SipaSweepStats {
  open: number;
  unswept: number;
  oldestUnsweptAgeSeconds: number;
}

export type SipaSweepStatsByLabel = Map<string, SipaSweepStats>;

export type OperationExtractor = (tx: Tx, broadcaster: AztecAddress) => Promise<BroadcastL1Operation[]>;

interface BroadcastTarget {
  label: string;
  broadcaster: AztecAddress;
  node: ObserverNode;
}

interface Scan {
  target: BroadcastTarget;
  tag: Tag;
  extract: OperationExtractor;
}

export async function updateSipaSweeps(args: {
  client: PublicClient;
  manifest: DeploymentManifest;
  nodes: NodesByLabel;
  store: SipaSweepStore;
  config: SipaSweepCheckConfig;
  nowSeconds: number;
  extractOperations?: OperationExtractor;
}): Promise<CheckResult<SipaSweepStatsByLabel>> {
  const state = await args.store.load();
  const tag = await l1OperationLogTag();
  const extract = args.extractOperations ?? extractBroadcastOperations;
  const targets = broadcastTargets(args.manifest, args.nodes);
  const failures: LabelFailure[] = [];
  for (const target of targets) {
    try {
      await discoverSweeps({ target, tag, extract }, state);
    } catch (error) {
      failures.push(labelFailure(target.label, error));
    }
  }
  pruneProcessedTxs(state);
  await settleRows({ client: args.client, state, config: args.config, nowSeconds: args.nowSeconds });
  await args.store.save(state);
  return { value: summarize(state, targets, { config: args.config, nowSeconds: args.nowSeconds }), failures };
}

async function extractBroadcastOperations(tx: Tx, broadcaster: AztecAddress): Promise<BroadcastL1Operation[]> {
  return extractL1Operations(tx, await l1OperationEventSelector(), broadcaster);
}

function broadcastTargets(manifest: DeploymentManifest, nodes: NodesByLabel): BroadcastTarget[] {
  const targets: BroadcastTarget[] = [];
  for (const deployment of manifest.deployments) {
    const node = nodes.get(deployment.label);
    if (deployment.l2Broadcaster === undefined) {
      log.info(`entry ${deployment.label} has no l2Broadcaster; the SIPA sweep check skips it`);
      continue;
    }
    if (node === undefined) {
      continue;
    }
    const broadcaster = AztecAddress.fromStringUnsafe(deployment.l2Broadcaster);
    if (targets.some(target => target.broadcaster.equals(broadcaster))) {
      continue;
    }
    targets.push({ label: deployment.label, broadcaster, node });
  }
  return targets;
}

async function discoverSweeps(scan: Scan, state: SipaSweepState): Promise<void> {
  const { node, broadcaster } = scan.target;
  const key = broadcaster.toString();
  const [head, proven] = await Promise.all([readBlockNumber(node, 'proposed'), readBlockNumber(node, 'proven')]);
  const fromBlock = (state.cursorByBroadcaster[key] ?? Math.min(proven, head)) + 1;
  if (head >= fromBlock) {
    const [logs] = await queryAllPublicLogsByTags(node, {
      contractAddress: broadcaster,
      tags: [scan.tag],
      fromBlock: BlockNumber(fromBlock),
      toBlock: BlockNumber(head + 1),
    });
    for (const entry of logs) {
      await recordBroadcast(scan, entry, state);
    }
  }
  state.cursorByBroadcaster[key] = Math.min(proven, head);
}

async function recordBroadcast(scan: Scan, entry: LogResult, state: SipaSweepState): Promise<void> {
  const l2TxHash = entry.txHash.toString();
  if (state.processedTxs[l2TxHash] !== undefined) {
    return;
  }
  const { label, broadcaster, node } = scan.target;
  const tx = await node.getTxByHash(entry.txHash);
  if (tx === undefined) {
    log.warn('broadcast tx no longer held by the node; its sweep payload is unrecoverable', {
      event: 'l1_operation_tx_unavailable',
      l2TxHash,
      l2BlockNumber: entry.blockNumber,
    });
  } else {
    for (const operation of await scan.extract(tx, broadcaster)) {
      const sweep =
        operation.condition.kind === L1OperationConditionKind.Immediate && decodeSipaSweepOperation(operation);
      if (sweep) {
        addRow(state, {
          label,
          sipa: sweep.sipa,
          token: sweep.token,
          firstSeen: Number(entry.blockTimestamp),
          l2TxHash,
        });
      }
    }
  }
  state.processedTxs[l2TxHash] = entry.blockNumber;
}

async function readBlockNumber(node: ObserverNode, tag: 'proposed' | 'proven'): Promise<number> {
  const block = await node.getBlockData(tag);
  if (block === undefined) {
    throw new Error(`the node has no ${tag} L2 block`);
  }
  return block.header.globalVariables.blockNumber;
}

function addRow(state: SipaSweepState, row: SipaSweepRow): void {
  const open = state.rows.some(
    existing => sameAddress(existing.sipa, row.sipa) && sameAddress(existing.token, row.token),
  );
  if (!open) {
    state.rows.push(row);
  }
}

function pruneProcessedTxs(state: SipaSweepState): void {
  const cursors = Object.values(state.cursorByBroadcaster);
  if (cursors.length === 0) {
    return;
  }
  const floor = Math.min(...cursors);
  for (const [l2TxHash, blockNumber] of Object.entries(state.processedTxs)) {
    if (blockNumber <= floor) {
      delete state.processedTxs[l2TxHash];
    }
  }
}

async function settleRows(args: {
  client: PublicClient;
  state: SipaSweepState;
  config: SipaSweepCheckConfig;
  nowSeconds: number;
}): Promise<void> {
  const { state } = args;
  const balances = await Promise.all(
    state.rows.map(row =>
      args.client.readContract({ address: row.token, abi: erc20Abi, functionName: 'balanceOf', args: [row.sipa] }),
    ),
  );
  state.rows = state.rows.filter((row, index) => {
    if (balances[index] === 0n) {
      return false;
    }
    if (args.nowSeconds - row.firstSeen > args.config.rowTtlSeconds) {
      log.warn(`sipa ${row.sipa} of ${row.label} still holds ${row.token} after the row TTL; dropping it`, {
        event: 'sipa_sweep_row_expired',
        sipa: row.sipa,
        token: row.token,
        l2TxHash: row.l2TxHash,
      });
      return false;
    }
    return true;
  });
}

function summarize(
  state: SipaSweepState,
  targets: BroadcastTarget[],
  args: { config: SipaSweepCheckConfig; nowSeconds: number },
): SipaSweepStatsByLabel {
  const stats: SipaSweepStatsByLabel = new Map();
  for (const { label } of targets) {
    const rows = state.rows.filter(row => row.label === label);
    const ages = rows.map(row => Math.max(args.nowSeconds - row.firstSeen, 0));
    const unswept = ages.filter(age => age > args.config.stuckAfterSeconds);
    stats.set(label, {
      open: rows.length,
      unswept: unswept.length,
      oldestUnsweptAgeSeconds: unswept.reduce((oldest, age) => Math.max(oldest, age), 0),
    });
  }
  return stats;
}

function sameAddress(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}
