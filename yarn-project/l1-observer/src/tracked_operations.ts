import { createLogger } from '@aztec-labs/foundation/log';

import { OxidePortalAbi } from '@oxide/l1-contracts/abis/OxidePortal.js';
import { predictEscrowAddressLocally } from '@oxide/l1-contracts/escrow.js';
import {
  BRIDGE_ESCROW_FACTORY_ABIS,
  SWAP_ESCROW_FACTORY_ABIS,
  classifyL1Operation,
} from '@oxide/l1-contracts/l1_operation_kind.js';
import { decodeSubsidizedDeployAndSweep } from '@oxide/l1-contracts/sipa_sweep_operation.js';
import { type BroadcastL1Operation, L1OperationConditionKind } from '@oxide/oxide-lib/l1_operation_calldata.js';
import { MAX_PRIORITY_FEE_WEI } from '@oxide/oxide-lib/oxide_constants.gen.js';

import {
  type Abi,
  type Address,
  type ContractFunctionParameters,
  type Hex,
  type PublicClient,
  decodeFunctionData,
  erc20Abi,
  getAddress,
  parseAbi,
  zeroAddress,
} from 'viem';

import type { NodesByLabel } from './aztec_node.js';
import {
  type BroadcastTarget,
  type OperationExtractor,
  type ScannedOperation,
  broadcastTargets,
  extractBroadcastOperations,
  labelsOf,
  manifestBroadcasters,
  pruneProcessedTxs,
  scanBroadcasts,
} from './broadcast_scan.js';
import { type CheckResult, type Deadline, type LabelFailure, labelFailure } from './checks.js';
import type { Deployment, DeploymentManifest } from './deployment_manifest.js';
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
  migrationPendingAfterSeconds: number;
  rowTtlSeconds: number;
  unfundedRowTtlSeconds: number;
  lookbackBlocks: number;
}

export interface TrackedOperationStats {
  unexecuted: number;
  oldestUnexecutedAgeSeconds: number;
  refundPending: number;
  refundPendingOldestAgeSeconds: number;
  sweepPending: number;
  sweepPendingOldestAgeSeconds: number;
}

export type TrackedOperationStatsByLabel = Map<string, TrackedOperationStats>;

interface Watch {
  recipient: Address;
  token: Address;
  threshold: bigint;
  nullifiers?: Hex[];
  owns: (deployment: Deployment) => boolean;
  acrossEntries?: boolean;
}

const ESCROW_FACTORY_FIELDS = [
  'swapEscrowFactory',
  'swapEscrowFactoryV2',
  'cctpBridgeEscrowFactory',
  'acrossBridgeEscrowFactory',
] as const;

type EscrowFactoryField = (typeof ESCROW_FACTORY_FIELDS)[number];

interface SettleContext extends TrackedOperationCheckConfig {
  nowSeconds: number;
  deployments: Deployment[];
}

interface Simulation {
  outcome: string;
  gas?: bigint;
}

interface Pricing {
  gasPrice: bigint;
  tokenWeiPerEthByLabel: Map<string, bigint>;
}

const ESCROW_FACTORY_ABI = [...SWAP_ESCROW_FACTORY_ABIS, ...BRIDGE_ESCROW_FACTORY_ABIS].flatMap(abi =>
  abi.filter(item => item.type === 'function' && item.name === 'deployAndExecute'),
);

const REFUND_FUNCTIONS = ['refundFrozenNotes', 'refundFrozenDeposit', 'refundUnprocessedDeposit'];

const REFUND_ABI = (OxidePortalAbi as Abi).filter(
  item => item.type === 'function' && REFUND_FUNCTIONS.includes(item.name),
);

const WATCHES: Record<TrackedKind, (operation: BroadcastL1Operation) => Watch | undefined> = {
  swap: operation => escrowWatch(operation, ['swapEscrowFactory', 'swapEscrowFactoryV2']),
  bridge: operation => escrowWatch(operation, ['cctpBridgeEscrowFactory', 'acrossBridgeEscrowFactory']),
  refund: refundWatch,
  ['metadata_sweep']: metadataSweepWatch,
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
  deadline?: Deadline;
}): Promise<CheckResult<TrackedOperationStatsByLabel>> {
  const state = await args.store.load();
  const targets = broadcastTargets(args.manifest, args.nodes, deployment => deployment);
  const failures: LabelFailure[] = [];
  for (const target of targets) {
    try {
      const scan = { target, manifest: args.manifest, state, nowSeconds: args.nowSeconds };
      await scanBroadcasts(target, state, {
        extract,
        visit: scanned => Promise.resolve(track(scan, scanned)),
        seedLookbackBlocks: args.config.lookbackBlocks,
      });
    } catch (error) {
      failures.push(...labelsOf([target]).map(label => labelFailure(label, error)));
    }
  }
  pruneProcessedTxs(state);
  failures.push(...(await settleRows(args.client, state, { ...args.config, nowSeconds: args.nowSeconds })));
  if (args.deadline?.expired) {
    throw new Error('check deadline passed before save');
  }
  await args.store.save(state);
  const labels = [...new Set([...labelsOf(targets), ...state.rows.map(row => row.label)])];
  return { value: summarize(state, labels, args), failures };
}

async function scanTargets(
  args: {
    config: TrackedOperationCheckConfig;
    nowSeconds: number;
    extractOperations?: OperationExtractor;
    deadline?: Deadline;
  },
  state: TrackedOperationState,
  targets: BroadcastTarget<Deployment>[],
): Promise<LabelFailure[]> {
  const failures: LabelFailure[] = [];
  for (const target of targets) {
    try {
      const scan = { target, state, nowSeconds: args.nowSeconds };
      await scanBroadcasts(target, state, {
        extract: args.extractOperations ?? extractBroadcastOperations,
        visit: scanned => Promise.resolve(trackSafely(scan, scanned)),
        seedLookbackBlocks: args.config.lookbackBlocks,
        deadline: args.deadline,
      });
    } catch (error) {
      failures.push(...labelsOf([target]).map(label => labelFailure(label, error)));
    }
  }
  return failures;
}

interface Scan {
  target: BroadcastTarget<Deployment>;
  manifest: DeploymentManifest;
  state: TrackedOperationState;
  nowSeconds: number;
}

function trackSafely(scan: Scan, scanned: ScannedOperation): void {
  try {
    track(scan, scanned);
  } catch (error) {
    log.error(`tracking an operation of broadcast tx ${scanned.l2TxHash} failed; the check skips it`, error, {
      event: 'tracked_operation_failed',
      l2TxHash: scanned.l2TxHash,
    });
  }
}

function track(scan: Scan, scanned: ScannedOperation): void {
  const kind = classifyL1Operation(scanned.operation);
  const watch = isTracked(kind) ? WATCHES[kind](scanned.operation) : undefined;
  if (!isTracked(kind) || watch === undefined) {
    return;
  }
  const entry = (watch.acrossEntries ? scan.manifest.deployments : scan.target.entries).find(watch.owns);
  if (entry === undefined) {
    log.warn(`${kind} operation for ${watch.recipient} belongs to no manifest entry; the check ignores it`, {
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
    ...(watch.nullifiers === undefined ? {} : { nullifiers: watch.nullifiers }),
    l2TxHash: scanned.l2TxHash,
    broadcastAt: scanned.broadcastAt,
    firstSeen: scan.nowSeconds,
  });
}

function isTracked(kind: string): kind is TrackedKind {
  return Object.hasOwn(WATCHES, kind);
}

function escrowWatch(operation: BroadcastL1Operation, factories: EscrowFactoryField[]): Watch | undefined {
  const { condition } = operation;
  if (condition.kind !== L1OperationConditionKind.Balance) {
    return undefined;
  }
  const recipient = getAddress(condition.recipient.toString());
  const factory = getAddress(operation.target.toString());
  const threshold = relayerTipOf(operation);
  if (threshold === undefined || !predictsEscrow(operation, factory, recipient)) {
    log.warn(`escrow operation for ${recipient} on ${factory} is not a valid escrow deploy; the check ignores it`, {
      event: 'tracked_operation_invalid',
      recipient,
      factory,
    });
    return undefined;
  }
  const token = getAddress(condition.token.toString());
  const payoutToken = operation.payoutToken.toString();
  return {
    recipient,
    token,
    threshold,
    owns: deployment =>
      sameAddress(deployment.token, token) &&
      sameAddress(deployment.token, payoutToken) &&
      factories.some(field => sameAddress(deployment[field] ?? '', factory)),
  };
}

function metadataSweepWatch(operation: BroadcastL1Operation): Watch | undefined {
  const { condition } = operation;
  const call = decodeSubsidizedDeployAndSweep(operation);
  if (call === undefined || condition.kind !== L1OperationConditionKind.Balance) {
    return undefined;
  }
  return {
    recipient: getAddress(condition.recipient.toString()),
    token: getAddress(condition.token.toString()),
    threshold: 0n,
    owns: deployment => sameAddress(deployment.depositSubsidy, call.depositSubsidy),
  };
}

function refundWatch(operation: BroadcastL1Operation): Watch | undefined {
  const nullifiers = refundNullifiersOf(operation);
  if (nullifiers === undefined) {
    return undefined;
  }
  const portal = getAddress(operation.target.toString());
  return {
    recipient: portal,
    token: getAddress(operation.payoutToken.toString()),
    threshold: 0n,
    nullifiers,
    owns: deployment => sameAddress(deployment.portal, portal),
    acrossEntries: true,
  };
}

function refundNullifiersOf(operation: BroadcastL1Operation): Hex[] | undefined {
  try {
    const { args } = decodeFunctionData({ abi: REFUND_ABI, data: `0x${operation.calldata.toString('hex')}` });
    const call = args?.[0] as { nullifiers?: readonly Hex[]; siloedNullifier?: Hex } | undefined;
    const nullifiers = call?.nullifiers ?? (call?.siloedNullifier === undefined ? [] : [call.siloedNullifier]);
    return nullifiers.length === 0 ? undefined : [...nullifiers];
  } catch {
    return undefined;
  }
}

function predictsEscrow(operation: BroadcastL1Operation, factory: Address, recipient: Address): boolean {
  const args = operation.calldata.subarray(4);
  if (args.length > MAX_ESCROW_ARGS_SIZE) {
    return false;
  }
  const encodedArgs = `0x${args.toString('hex')}` as const;
  return sameAddress(predictEscrowAddressLocally(factory, encodedArgs), recipient);
}

function relayerTipOf(operation: BroadcastL1Operation): bigint | undefined {
  try {
    const { args } = decodeFunctionData({
      abi: ESCROW_FACTORY_ABI,
      data: `0x${operation.calldata.toString('hex')}`,
    });
    const tip = (args?.[0] as { relayerTip?: unknown } | undefined)?.relayerTip;
    return typeof tip === 'bigint' ? tip : undefined;
  } catch {
    return undefined;
  }
}

function addRow(state: TrackedOperationState, row: TrackedOperationRow): void {
  const key = rowKey(row);
  if (!state.rows.some(existing => rowKey(existing) === key)) {
    state.rows.push(row);
  }
}

function rowKey(row: TrackedOperationRow): string {
  return (row.nullifiers === undefined ? `${row.recipient}:${row.token}` : row.nullifiers.join(':')).toLowerCase();
}

function readsOf(row: TrackedOperationRow): ContractFunctionParameters[] {
  if (row.kind === 'refund') {
    return (row.nullifiers ?? []).map(nullifier => ({
      address: row.recipient,
      abi: OxidePortalAbi,
      functionName: '$isRefundNullifierSpent',
      args: [nullifier],
    }));
  }
  return [{ address: row.token, abi: erc20Abi, functionName: 'balanceOf', args: [row.recipient] }];
}

async function settleRows(
  client: PublicClient,
  state: TrackedOperationState,
  context: SettleContext,
): Promise<LabelFailure[]> {
  const reads = state.rows.map(readsOf);
  const results = await multicallInChunks<unknown>(client, reads.flat());
  const failures: LabelFailure[] = [];
  let offset = 0;
  state.rows = state.rows.filter((row, index) => {
    const rowResults = results.slice(offset, (offset += reads[index].length));
    const failure = rowResults.find(result => result.status === 'failure');
    if (failure !== undefined) {
      failures.push(labelFailure(row.label, failure.error));
      row.failingSince ??= context.nowSeconds;
      return !expired(row, context.nowSeconds - row.failingSince, context.rowTtlSeconds);
    }
    delete row.failingSince;
    const values = rowResults.map(result => (result.status === 'success' ? result.result : undefined));
    return row.kind === 'refund'
      ? !values.every(Boolean) && !expired(row, row.firstSeen, context)
      : keepRow(row, values[0] as bigint, context);
  });
  return failures;
}

function keepRow(row: TrackedOperationRow, balance: bigint, context: SettleContext): boolean {
  if (balance > BigInt(row.threshold)) {
    row.fundedAt ??= context.nowSeconds;
    return true;
  }
  return row.fundedAt === undefined && !expired(row, context.nowSeconds - row.firstSeen, context.unfundedRowTtlSeconds);
}

function expired(row: TrackedOperationRow, ageSeconds: number, ttlSeconds: number): boolean {
  if (ageSeconds <= ttlSeconds) {
    return false;
  }
  log.warn(`${row.kind} operation for ${row.recipient} of ${row.label} did not settle within the row TTL; dropping it`, {
    event: 'tracked_operation_row_expired',
    recipient: row.recipient,
    token: row.token,
    l2TxHash: row.l2TxHash,
  });
  return true;
}

function capRows(state: TrackedOperationState): Map<string, number> {
  const ranked = [...state.rows].sort(
    (a, b) =>
      rankOf(a) - rankOf(b) || (rankOf(a) === UNFUNDED_RANK ? b.firstSeen - a.firstSeen : a.firstSeen - b.firstSeen),
  );
  const counts = new Map<string, number>();
  const capped = new Map<string, number>();
  const kept = new Set<TrackedOperationRow>();
  for (const row of ranked) {
    const count = counts.get(row.label) ?? 0;
    if (count < MAX_ROWS_PER_LABEL) {
      kept.add(row);
      counts.set(row.label, count + 1);
    } else {
      capped.set(row.label, (capped.get(row.label) ?? 0) + 1);
    }
  }
  for (const [label, count] of capped) {
    log.warn(`${count} tracked rows of ${label} are above the cap of ${MAX_ROWS_PER_LABEL} per label; dropping them`, {
      event: 'tracked_operation_rows_capped',
      label,
      count,
    });
  }
  state.rows = state.rows.filter(row => kept.has(row));
  return capped;
}

function rankOf(row: TrackedOperationRow): number {
  if (row.fundedAt === undefined) {
    return UNFUNDED_RANK;
  }
  const untested = row.simulation === undefined && BigInt(row.threshold) > 0n;
  return row.simulation === RUNS || untested ? 0 : UNFUNDED_RANK + 1;
}

function summarize(
  state: TrackedOperationState,
  labels: string[],
  args: { config: TrackedOperationCheckConfig; nowSeconds: number },
): TrackedOperationStatsByLabel {
  const { config, nowSeconds } = args;
  const ageSince = (time: number | undefined) => (time === undefined ? [] : [Math.max(nowSeconds - time, 0)]);
  const stats: TrackedOperationStatsByLabel = new Map();
  for (const label of labels) {
    const rows = state.rows.filter(row => row.label === label);
    const escrows = pending(
      rows.filter(row => SWAP_ESCROW_KINDS.includes(row.kind)).flatMap(row => ageSince(row.fundedAt)),
      config.stuckAfterSeconds,
    );
    const refunds = pending(
      rows.filter(row => row.kind === 'refund').flatMap(row => ageSince(row.broadcastAt)),
      config.migrationPendingAfterSeconds,
    );
    const sweeps = pending(
      rows.filter(row => row.kind === 'metadata_sweep').flatMap(row => ageSince(row.fundedAt)),
      config.migrationPendingAfterSeconds,
    );
    stats.set(label, {
      unexecuted: escrows.count,
      oldestUnexecutedAgeSeconds: escrows.oldest,
      refundPending: refunds.count,
      refundPendingOldestAgeSeconds: refunds.oldest,
      sweepPending: sweeps.count,
      sweepPendingOldestAgeSeconds: sweeps.oldest,
    });
  }
  return stats;
}

function pending(ages: number[], afterSeconds: number): { count: number; oldest: number } {
  const late = ages.filter(age => age > afterSeconds);
  return { count: late.length, oldest: late.reduce((oldest, age) => Math.max(oldest, age), 0) };
}

function sameAddress(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}
