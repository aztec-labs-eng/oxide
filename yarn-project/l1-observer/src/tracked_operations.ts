import { createLogger } from '@aztec-labs/foundation/log';

import { AcrossBridgeEscrowFactoryAbi } from '@oxide/l1-contracts/abis/AcrossBridgeEscrowFactory.js';
import { CCTPBridgeEscrowFactoryAbi } from '@oxide/l1-contracts/abis/CCTPBridgeEscrowFactory.js';
import { SwapEscrowFactoryAbi } from '@oxide/l1-contracts/abis/SwapEscrowFactory.js';
import { classifyL1Operation } from '@oxide/l1-contracts/l1_operation_kind.js';
import { LegacySwapEscrowFactoryAbi } from '@oxide/l1-contracts/swap_on_withdraw.js';
import { type BroadcastL1Operation, L1OperationConditionKind } from '@oxide/oxide-lib/l1_operation_calldata.js';

import { type Abi, type Address, type PublicClient, decodeFunctionData, erc20Abi, getAddress } from 'viem';

import type { NodesByLabel } from './aztec_node.js';
import {
  type BroadcastTarget,
  type OperationExtractor,
  type ScannedOperation,
  broadcastTargets,
  extractBroadcastOperations,
  labelsOf,
  pruneProcessedTxs,
  scanBroadcasts,
} from './broadcast_scan.js';
import { type CheckResult, type LabelFailure, labelFailure } from './checks.js';
import type { DeploymentManifest } from './deployment_manifest.js';
import { multicallInChunks } from './multicall.js';
import type {
  TrackedKind,
  TrackedOperationRow,
  TrackedOperationState,
  TrackedOperationStore,
} from './tracked_operation_store.js';

const log = createLogger('oxide:l1-observer:tracked-operations');

export interface TrackedOperationCheckConfig {
  stuckAfterSeconds: number;
  rowTtlSeconds: number;
}

export interface SwapEscrowStats {
  unexecuted: number;
  oldestUnexecutedAgeSeconds: number;
}

export type SwapEscrowStatsByLabel = Map<string, SwapEscrowStats>;

interface Watch {
  recipient: Address;
  token: Address;
  threshold: bigint;
}

interface TrackedEntry {
  label: string;
  token: Address;
}

const ESCROW_FACTORY_ABI = [
  SwapEscrowFactoryAbi,
  LegacySwapEscrowFactoryAbi,
  CCTPBridgeEscrowFactoryAbi,
  AcrossBridgeEscrowFactoryAbi,
].flatMap(abi => (abi as Abi).filter(item => item.type === 'function' && item.name === 'deployAndExecute'));

const WATCHES: Record<TrackedKind, (operation: BroadcastL1Operation) => Watch | undefined> = {
  swap: escrowWatch,
  bridge: escrowWatch,
};

const SWAP_ESCROW_KINDS: TrackedKind[] = ['swap', 'bridge'];

export async function updateTrackedOperations(args: {
  client: PublicClient;
  manifest: DeploymentManifest;
  nodes: NodesByLabel;
  store: TrackedOperationStore;
  config: TrackedOperationCheckConfig;
  nowSeconds: number;
  extractOperations?: OperationExtractor;
}): Promise<CheckResult<SwapEscrowStatsByLabel>> {
  const state = await args.store.load();
  const extract = args.extractOperations ?? extractBroadcastOperations;
  const targets = broadcastTargets(args.manifest, args.nodes, ({ label, token }) => ({ label, token }));
  const failures: LabelFailure[] = [];
  for (const target of targets) {
    try {
      const scan = { target, state, nowSeconds: args.nowSeconds };
      await scanBroadcasts(target, state, { extract, visit: scanned => Promise.resolve(track(scan, scanned)) });
    } catch (error) {
      failures.push(...labelsOf([target]).map(label => labelFailure(label, error)));
    }
  }
  pruneProcessedTxs(state);
  failures.push(...(await settleRows(args.client, state, { ...args.config, nowSeconds: args.nowSeconds })));
  await args.store.save(state);
  return { value: summarize(state, labelsOf(targets), args), failures };
}

interface Scan {
  target: BroadcastTarget<TrackedEntry>;
  state: TrackedOperationState;
  nowSeconds: number;
}

function track(scan: Scan, scanned: ScannedOperation): void {
  const kind = classifyL1Operation(scanned.operation);
  const watch = isTracked(kind) ? WATCHES[kind](scanned.operation) : undefined;
  if (!isTracked(kind) || watch === undefined) {
    return;
  }
  const entry = scan.target.entries.find(candidate => sameAddress(candidate.token, watch.token));
  if (entry === undefined) {
    log.warn(`${kind} operation funds ${watch.recipient} with a token of no manifest entry; the check ignores it`, {
      event: 'tracked_operation_foreign',
      recipient: watch.recipient,
      token: watch.token,
      l2TxHash: scanned.l2TxHash,
    });
    return;
  }
  addRow(scan.state, {
    label: entry.label,
    kind,
    recipient: watch.recipient,
    token: watch.token,
    threshold: watch.threshold.toString(),
    l2TxHash: scanned.l2TxHash,
    l2BlockNumber: scanned.l2BlockNumber,
    broadcastAt: scanned.broadcastAt,
    firstSeen: scan.nowSeconds,
  });
}

function isTracked(kind: string): kind is TrackedKind {
  return Object.hasOwn(WATCHES, kind);
}

function escrowWatch(operation: BroadcastL1Operation): Watch | undefined {
  const { condition } = operation;
  if (condition.kind !== L1OperationConditionKind.Balance) {
    return undefined;
  }
  return {
    recipient: getAddress(condition.recipient.toString()),
    token: getAddress(condition.token.toString()),
    threshold: relayerTipOf(operation),
  };
}

function relayerTipOf(operation: BroadcastL1Operation): bigint {
  try {
    const { args } = decodeFunctionData({
      abi: ESCROW_FACTORY_ABI,
      data: `0x${operation.calldata.toString('hex')}`,
    });
    const tip = (args?.[0] as { relayerTip?: unknown } | undefined)?.relayerTip;
    return typeof tip === 'bigint' ? tip : 0n;
  } catch {
    return 0n;
  }
}

function addRow(state: TrackedOperationState, row: TrackedOperationRow): void {
  const key = rowKey(row);
  if (!state.rows.some(existing => rowKey(existing) === key)) {
    state.rows.push(row);
  }
}

function rowKey(row: TrackedOperationRow): string {
  return `${row.recipient}:${row.token}`.toLowerCase();
}

async function settleRows(
  client: PublicClient,
  state: TrackedOperationState,
  context: TrackedOperationCheckConfig & { nowSeconds: number },
): Promise<LabelFailure[]> {
  const balances = await multicallInChunks<bigint>(
    client,
    state.rows.map(row => ({ address: row.token, abi: erc20Abi, functionName: 'balanceOf', args: [row.recipient] })),
  );
  const failures: LabelFailure[] = [];
  state.rows = state.rows.filter((row, index) => {
    const balance = balances[index];
    if (balance.status === 'failure') {
      failures.push(labelFailure(row.label, balance.error));
      return true;
    }
    return keepRow(row, balance.result, context);
  });
  return failures;
}

function keepRow(
  row: TrackedOperationRow,
  balance: bigint,
  context: TrackedOperationCheckConfig & { nowSeconds: number },
): boolean {
  if (balance > BigInt(row.threshold)) {
    row.fundedAt ??= context.nowSeconds;
    return true;
  }
  if (row.fundedAt !== undefined) {
    return false;
  }
  if (context.nowSeconds - row.firstSeen <= context.rowTtlSeconds) {
    return true;
  }
  log.warn(`${row.kind} recipient ${row.recipient} of ${row.label} was not funded within the row TTL; dropping it`, {
    event: 'tracked_operation_row_expired',
    recipient: row.recipient,
    token: row.token,
    l2TxHash: row.l2TxHash,
  });
  return false;
}

function summarize(
  state: TrackedOperationState,
  labels: string[],
  args: { config: TrackedOperationCheckConfig; nowSeconds: number },
): SwapEscrowStatsByLabel {
  const stats: SwapEscrowStatsByLabel = new Map();
  for (const label of labels) {
    const ages = state.rows
      .filter(row => row.label === label && SWAP_ESCROW_KINDS.includes(row.kind))
      .flatMap(row => (row.fundedAt === undefined ? [] : [Math.max(args.nowSeconds - row.fundedAt, 0)]))
      .filter(age => age > args.config.stuckAfterSeconds);
    stats.set(label, {
      unexecuted: ages.length,
      oldestUnexecutedAgeSeconds: ages.reduce((oldest, age) => Math.max(oldest, age), 0),
    });
  }
  return stats;
}

function sameAddress(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}
