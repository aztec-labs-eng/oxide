import { createLogger } from '@aztec-labs/foundation/log';

import { DepositSubsidyAbi } from '@oxide/l1-contracts/abis/DepositSubsidy.js';
import { OxidePortalAbi } from '@oxide/l1-contracts/abis/OxidePortal.js';
import { MAX_ESCROW_ARGS_SIZE, predictEscrowAddressLocally } from '@oxide/l1-contracts/escrow.js';
import {
  BRIDGE_ESCROW_FACTORY_ABIS,
  LegacyFrozenDepositRefundAbi,
  SWAP_ESCROW_FACTORY_ABIS,
  classifyL1Operation,
} from '@oxide/l1-contracts/l1_operation_kind.js';
import { type BroadcastL1Operation, L1OperationConditionKind } from '@oxide/oxide-lib/l1_operation_calldata.js';
import { MAX_PRIORITY_FEE_WEI } from '@oxide/oxide-lib/oxide_constants.gen.js';

import {
  type Abi,
  type Address,
  BaseError,
  type ContractFunctionParameters,
  ExecutionRevertedError,
  type Hex,
  type PublicClient,
  decodeErrorResult,
  decodeFunctionData,
  erc20Abi,
  getAddress,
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
import { type ReadResult, multicallInChunks, resultOf } from './multicall.js';
import { readTokenWeiPerEth } from './price_feed.js';
import type {
  TrackedKind,
  TrackedOperationRow,
  TrackedOperationState,
  TrackedOperationStore,
} from './tracked_operation_store.js';

const log = createLogger('oxide:l1-observer:tracked-operations');

export interface TrackedOperationCheckConfig {
  stuckAfterSeconds: number;
  refundResimulateAfterSeconds: number;
  rowTtlSeconds: number;
  unfundedRowTtlSeconds: number;
  lookbackBlocks: number;
}

export interface TrackedOperationStats {
  unexecuted: number;
  oldestUnexecutedAgeSeconds: number;
  capped: number;
  factories: number;
  refundPending: number;
  refundPendingOldestAgeSeconds: number;
}

export type TrackedOperationStatsByLabel = Map<string, TrackedOperationStats>;

interface Watch {
  target: Address;
  calldata: Hex;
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

type RowRead = { status: 'failure'; error: Error } | { status: 'success'; values: unknown[]; simulation?: string };

const MAX_ROWS_PER_LABEL = 100;

const RUNS = 'runs';

const TIP_BELOW_COST = 'tip below gas cost';

const UNFUNDED_RANK = 1;

const WEI_PER_ETH = 10n ** 18n;

const SIMULATION_SENDER = '0x000000000000000000000000000000000000dEaD';

const REFUND_DONE_ERROR = 'OxidePortal__RefundNullifierAlreadySpent';

const ESCROW_FACTORY_ABI = [...SWAP_ESCROW_FACTORY_ABIS, ...BRIDGE_ESCROW_FACTORY_ABIS].flatMap(abi =>
  abi.filter(item => item.type === 'function' && item.name === 'deployAndExecute'),
);

const PERMANENT_REFUND_ERRORS = [
  'OxidePortal__InvalidFrozenNotesRefundProof',
  'OxidePortal__InvalidFrozenDepositsRefundProof',
  'OxidePortal__InvalidUnprocessedDepositRefundProof',
  'ECDSAInvalidSignature',
  'ECDSAInvalidSignatureLength',
  'ECDSAInvalidSignatureS',
  ...(LegacyFrozenDepositRefundAbi as Abi).flatMap(item => (item.type === 'error' ? [item.name] : [])),
];

const STUCK_REFUND_ERRORS = ['OxidePortal__UnregisteredTEE', 'Caps__TxLimitSurpassed', 'Caps__GlobalLimitSurpassed'];

const REVERT_ABI = [
  OxidePortalAbi as Abi,
  LegacyFrozenDepositRefundAbi as Abi,
  ...SWAP_ESCROW_FACTORY_ABIS,
  ...BRIDGE_ESCROW_FACTORY_ABIS,
].flatMap(abi => abi.filter(item => item.type === 'error'));

const REFUND_FUNCTIONS = ['refundFrozenNotes', 'refundFrozenDeposits', 'refundUnprocessedDeposit'];

const REFUND_ABI = [
  ...(OxidePortalAbi as Abi).filter(item => item.type === 'function' && REFUND_FUNCTIONS.includes(item.name)),
  ...(LegacyFrozenDepositRefundAbi as Abi).filter(item => item.type === 'function'),
];

const WATCHES: Record<
  TrackedKind,
  (operation: BroadcastL1Operation, manifest: DeploymentManifest) => Watch | undefined
> = {
  swap: operation => escrowWatch(operation, ['swapEscrowFactory', 'swapEscrowFactoryV2']),
  bridge: operation => escrowWatch(operation, ['cctpBridgeEscrowFactory', 'acrossBridgeEscrowFactory']),
  refund: refundWatch,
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
  const failures = await scanTargets(args, state, targets);
  pruneProcessedTxs(state, manifestBroadcasters(args.manifest));
  const manifestLabels = new Set(args.manifest.deployments.map(deployment => deployment.label));
  state.rows = state.rows.filter(row => manifestLabels.has(row.label));
  const context = { ...args.config, nowSeconds: args.nowSeconds, deployments: args.manifest.deployments };
  failures.push(...(await settleRows(args.client, state, context)));
  const capped = capRows(state);
  if (args.deadline?.expired) {
    throw new Error('check deadline passed before save');
  }
  await args.store.save(state);
  const labels = [...new Set([...labelsOf(targets), ...state.rows.map(row => row.label)])];
  return { value: summarize(state, labels, { ...args, capped }), failures };
}

async function scanTargets(
  args: {
    manifest: DeploymentManifest;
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
      const scan = { target, manifest: args.manifest, state, nowSeconds: args.nowSeconds };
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
  const watch = isTracked(kind) ? WATCHES[kind](scanned.operation, scan.manifest) : undefined;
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
    target: watch.target,
    calldata: watch.calldata,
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
    target: factory,
    calldata: calldataOf(operation),
    recipient,
    token,
    threshold,
    owns: deployment =>
      sameAddress(deployment.token, token) &&
      sameAddress(deployment.token, payoutToken) &&
      factories.some(field => sameAddress(deployment[field] ?? '', factory)),
  };
}

function refundWatch(operation: BroadcastL1Operation, manifest: DeploymentManifest): Watch | undefined {
  const nullifiers = refundNullifiersOf(operation);
  if (nullifiers === undefined) {
    return undefined;
  }
  const target = getAddress(operation.target.toString());
  const migration = migrationOf(manifest, target);
  const portal = migration?.portal ?? target;
  return {
    target: portal,
    calldata: calldataOf(operation),
    recipient: portal,
    token: getAddress(operation.payoutToken.toString()),
    threshold: 0n,
    nullifiers,
    owns: deployment =>
      migration === undefined ? sameAddress(deployment.portal, portal) : deployment === migration.deployment,
    acrossEntries: true,
  };
}

function migrationOf(
  manifest: DeploymentManifest,
  subsidy: Address,
): { deployment: Deployment; portal: Address } | undefined {
  for (const deployment of manifest.deployments) {
    const source = deployment.migrationSources?.find(source => sameAddress(source.subsidy, subsidy));
    if (source !== undefined) {
      return { deployment, portal: source.portal };
    }
  }
  return undefined;
}

function refundNullifiersOf(operation: BroadcastL1Operation): Hex[] | undefined {
  try {
    const { args } = decodeFunctionData({ abi: REFUND_ABI, data: calldataOf(operation) });
    const call = args?.[0] as { nullifiers?: readonly Hex[]; siloedNullifier?: Hex } | undefined;
    const nullifiers = call?.nullifiers ?? (call?.siloedNullifier === undefined ? [] : [call.siloedNullifier]);
    return nullifiers.length === 0 ? undefined : [...nullifiers];
  } catch {
    return undefined;
  }
}

function calldataOf(operation: BroadcastL1Operation): Hex {
  return `0x${operation.calldata.toString('hex')}`;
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
    const { args } = decodeFunctionData({ abi: ESCROW_FACTORY_ABI, data: calldataOf(operation) });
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
  return (row.kind === 'refund' ? row.calldata : `${row.recipient}:${row.token}`).toLowerCase();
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
  const reads = await readRows(client, state.rows, context);
  const failures: LabelFailure[] = [];
  state.rows = state.rows.filter((row, index) => {
    const read = reads[index];
    if (read.status === 'failure') {
      failures.push(labelFailure(row.label, read.error));
      row.failingSince ??= context.nowSeconds;
      return !expired(row, context.nowSeconds - row.failingSince, context.rowTtlSeconds);
    }
    delete row.failingSince;
    return row.kind === 'refund' ? keepRefund(row, read, context) : keepRow(row, read, context);
  });
  state.rows = state.rows.filter(
    row => row.fundedAt === undefined || !expired(row, context.nowSeconds - row.fundedAt, context.rowTtlSeconds),
  );
  return failures;
}

interface ReadEnv {
  client: PublicClient;
  context: SettleContext;
  pricing: () => Promise<Pricing | undefined>;
}

async function readRows(client: PublicClient, rows: TrackedOperationRow[], context: SettleContext): Promise<RowRead[]> {
  const reads = rows.map(readsOf);
  const results = await multicallInChunks<unknown>(client, reads.flat());
  let offset = 0;
  const values = reads.map(rowReads => valuesOf(results.slice(offset, (offset += rowReads.length))));
  const stuck = rows.filter((row, index) => row.kind !== 'refund' && simulates(row, values[index], context));
  let pricing: Promise<Pricing | undefined> | undefined;
  const env: ReadEnv = {
    client,
    context,
    pricing: () => (pricing ??= readPricing(client, pricedDeployments(context.deployments, stuck))),
  };
  return Promise.all(rows.map((row, index) => readRow(env, row, values[index])));
}

function valuesOf(results: ReadResult<unknown>[]): unknown[] | Error {
  try {
    return results.map(resultOf);
  } catch (error) {
    return error as Error;
  }
}

function simulates(row: TrackedOperationRow, values: unknown[] | Error, context: SettleContext): boolean {
  return Array.isArray(values) && shouldSimulate(row, values, context);
}

async function readRow(env: ReadEnv, row: TrackedOperationRow, values: unknown[] | Error): Promise<RowRead> {
  if (!Array.isArray(values)) {
    return { status: 'failure', error: values };
  }
  try {
    if (!shouldSimulate(row, values, env.context)) {
      return { status: 'success', values };
    }
    return { status: 'success', values, simulation: await simulationOf(env, row) };
  } catch (error) {
    return { status: 'failure', error: error as Error };
  }
}

async function simulationOf(env: ReadEnv, row: TrackedOperationRow): Promise<string> {
  const simulation = await simulate(env.client, row);
  return row.kind === 'refund' ? simulation.outcome : outcomeOf(row, simulation, await env.pricing());
}

function shouldSimulate(row: TrackedOperationRow, values: unknown[], context: SettleContext): boolean {
  if (row.kind === 'refund') {
    return (
      !values.some(Boolean) &&
      !permanentlyReverts(row) &&
      (unsimulated(row) || context.nowSeconds - row.broadcastAt > context.refundResimulateAfterSeconds)
    );
  }
  const funded = (values[0] as bigint) > BigInt(row.threshold);
  return funded && row.fundedAt !== undefined && context.nowSeconds - row.fundedAt > context.stuckAfterSeconds;
}

function permanentlyReverts(row: TrackedOperationRow): boolean {
  return PERMANENT_REFUND_ERRORS.includes(row.simulation ?? '');
}

async function simulate(client: PublicClient, row: TrackedOperationRow): Promise<Simulation> {
  try {
    const gas = await client.estimateGas({ account: SIMULATION_SENDER, to: row.target, data: row.calldata });
    return { outcome: RUNS, gas };
  } catch (error) {
    const reverted = error instanceof BaseError ? error.walk(isRevert) : null;
    if (reverted === null) {
      throw error;
    }
    return { outcome: revertName((reverted as { data?: unknown }).data) };
  }
}

function outcomeOf(row: TrackedOperationRow, simulation: Simulation, pricing: Pricing | undefined): string {
  if (simulation.gas === undefined) {
    return simulation.outcome;
  }
  if (BigInt(row.threshold) === 0n && simulation.gas > 0n) {
    return TIP_BELOW_COST;
  }
  const tokenWeiPerEth = pricing?.tokenWeiPerEthByLabel.get(row.label);
  if (pricing === undefined || tokenWeiPerEth === undefined) {
    return simulation.outcome;
  }
  const cost = (simulation.gas * pricing.gasPrice * tokenWeiPerEth + WEI_PER_ETH - 1n) / WEI_PER_ETH;
  return BigInt(row.threshold) >= cost ? RUNS : TIP_BELOW_COST;
}

function pricedDeployments(deployments: Deployment[], stuck: TrackedOperationRow[]): Deployment[] {
  const labels = new Set(stuck.map(row => row.label));
  return deployments.filter(entry => labels.has(entry.label) && !sameAddress(entry.depositSubsidy, zeroAddress));
}

async function readPricing(client: PublicClient, deployments: Deployment[]): Promise<Pricing | undefined> {
  if (deployments.length === 0) {
    return undefined;
  }
  try {
    const [block, priorityFee] = await Promise.all([
      client.getBlock({ blockTag: 'latest' }),
      client.estimateMaxPriorityFeePerGas(),
    ]);
    const prices = await Promise.all(deployments.map(entry => readEntryTokenWeiPerEth(client, entry, block.timestamp)));
    const tokenWeiPerEthByLabel = new Map(
      deployments.flatMap((entry, index) =>
        prices[index] === undefined ? [] : [[entry.label, prices[index]] as const],
      ),
    );
    const cappedPriorityFee = priorityFee < MAX_PRIORITY_FEE_WEI ? priorityFee : MAX_PRIORITY_FEE_WEI;
    return { gasPrice: (block.baseFeePerGas ?? 0n) + cappedPriorityFee, tokenWeiPerEthByLabel };
  } catch (error) {
    log.warn(`L1 fee read failed; every stuck escrow that runs counts: ${(error as Error).message}`, {
      event: 'tracked_operation_pricing_failed',
    });
    return undefined;
  }
}

async function readEntryTokenWeiPerEth(
  client: PublicClient,
  entry: Deployment,
  nowSeconds: bigint,
): Promise<bigint | undefined> {
  try {
    const subsidy = { address: entry.depositSubsidy, abi: DepositSubsidyAbi } as const;
    const [feed, tokenDecimals] = await Promise.all([
      client.readContract({ ...subsidy, functionName: 'PRICE_FEED' }),
      client.readContract({ ...subsidy, functionName: 'TOKEN_DECIMALS' }),
    ]);
    return await readTokenWeiPerEth(client, { feed, tokenDecimals }, nowSeconds);
  } catch (error) {
    log.warn(`no token price for ${entry.label}; its stuck escrows with a nonzero tip count without a gas cost check`, {
      event: 'tracked_operation_price_unavailable',
      label: entry.label,
      error: (error as Error).message,
    });
    return undefined;
  }
}

function isRevert(error: unknown): boolean {
  return error instanceof ExecutionRevertedError || typeof (error as { data?: unknown }).data === 'string';
}

function revertName(data: unknown): string {
  if (typeof data !== 'string') {
    return 'execution reverted';
  }
  try {
    return decodeErrorResult({ abi: REVERT_ABI, data: data as Hex }).errorName;
  } catch {
    return data.slice(0, 10);
  }
}

function keepRefund(
  row: TrackedOperationRow,
  read: { values: unknown[]; simulation?: string },
  context: SettleContext,
): boolean {
  if (read.values.some(Boolean) || read.simulation === REFUND_DONE_ERROR) {
    return false;
  }
  noteSimulation(row, read.simulation);
  return !expired(row, context.nowSeconds - row.firstSeen, context.rowTtlSeconds);
}

function keepRow(row: TrackedOperationRow, read: { values: unknown[]; simulation?: string }, context: SettleContext) {
  if ((read.values[0] as bigint) > BigInt(row.threshold)) {
    row.fundedAt ??= context.nowSeconds;
    noteSimulation(row, read.simulation);
    return true;
  }
  return row.fundedAt === undefined && !expired(row, context.nowSeconds - row.firstSeen, context.unfundedRowTtlSeconds);
}

function noteSimulation(row: TrackedOperationRow, simulation: string | undefined): void {
  if (simulation !== undefined && simulation !== RUNS && simulation !== row.simulation) {
    log.warn(
      `${row.kind} operation ${row.l2TxHash} for ${row.recipient} of ${row.label} does not run (${simulation})`,
      {
        event: 'tracked_operation_reverts',
        recipient: row.recipient,
        revert: simulation,
        l2TxHash: row.l2TxHash,
      },
    );
  }
  row.simulation = simulation ?? row.simulation;
}

function reverts(row: TrackedOperationRow): boolean {
  return row.simulation !== undefined && row.simulation !== RUNS;
}

function expired(row: TrackedOperationRow, ageSeconds: number, ttlSeconds: number): boolean {
  if (ageSeconds <= ttlSeconds) {
    return false;
  }
  log.warn(
    `${row.kind} operation for ${row.recipient} of ${row.label} did not settle within the row TTL; dropping it`,
    {
      event: 'tracked_operation_row_expired',
      recipient: row.recipient,
      token: row.token,
      l2TxHash: row.l2TxHash,
    },
  );
  return true;
}

function capRows(state: TrackedOperationState): Map<string, number> {
  const rows = state.rows;
  const kept = new Set([
    ...keepFirst(
      rows.filter(row => row.kind !== 'refund'),
      escrowRank,
    ),
    ...keepFirst(
      rows.filter(row => row.kind === 'refund'),
      refundRank,
    ),
  ]);
  const capped = new Map<string, number>();
  for (const row of rows.filter(dropped => !kept.has(dropped))) {
    log.warn(`${row.label} tracks ${MAX_ROWS_PER_LABEL} ${row.kind} rows; the check drops the row of ${row.l2TxHash}`, {
      event: 'tracked_operation_rows_capped',
      label: row.label,
      l2TxHash: row.l2TxHash,
    });
    if (row.kind !== 'refund') {
      capped.set(row.label, (capped.get(row.label) ?? 0) + 1);
    }
  }
  state.rows = rows.filter(row => kept.has(row));
  return capped;
}

function escrowRank(a: TrackedOperationRow, b: TrackedOperationRow): number {
  const tier = escrowTier(a);
  return tier - escrowTier(b) || (tier === UNFUNDED_RANK ? b.firstSeen - a.firstSeen : a.firstSeen - b.firstSeen);
}

function escrowTier(row: TrackedOperationRow): number {
  if (row.fundedAt === undefined) {
    return UNFUNDED_RANK;
  }
  const untested = row.simulation === undefined && BigInt(row.threshold) > 0n;
  return row.simulation === RUNS || untested ? 0 : UNFUNDED_RANK + 1;
}

function unsimulated(row: TrackedOperationRow): boolean {
  return row.simulation === undefined;
}

function refundWaits(row: TrackedOperationRow): boolean {
  return row.simulation === RUNS || STUCK_REFUND_ERRORS.includes(row.simulation ?? '');
}

function refundTier(row: TrackedOperationRow): number {
  if (refundWaits(row)) {
    return 0;
  }
  return reverts(row) ? 2 : 1;
}

function refundRank(a: TrackedOperationRow, b: TrackedOperationRow): number {
  return refundTier(a) - refundTier(b) || a.firstSeen - b.firstSeen;
}

function keepFirst(
  rows: TrackedOperationRow[],
  rank: (a: TrackedOperationRow, b: TrackedOperationRow) => number,
): TrackedOperationRow[] {
  const counts = new Map<string, number>();
  return [...rows].sort(rank).filter(row => {
    const count = counts.get(row.label) ?? 0;
    counts.set(row.label, count + 1);
    return count < MAX_ROWS_PER_LABEL;
  });
}

function summarize(
  state: TrackedOperationState,
  labels: string[],
  args: {
    config: TrackedOperationCheckConfig;
    nowSeconds: number;
    capped: Map<string, number>;
    manifest: DeploymentManifest;
  },
): TrackedOperationStatsByLabel {
  const { config, nowSeconds } = args;
  const ageSince = (time: number | undefined) => (time === undefined ? [] : [Math.max(nowSeconds - time, 0)]);
  const stats: TrackedOperationStatsByLabel = new Map();
  for (const label of labels) {
    const rows = state.rows.filter(row => row.label === label);
    const escrows = pending(
      rows
        .filter(row => SWAP_ESCROW_KINDS.includes(row.kind) && row.simulation === RUNS)
        .flatMap(row => ageSince(row.fundedAt)),
      config.stuckAfterSeconds,
    );
    const refundAges = rows
      .filter(row => row.kind === 'refund' && refundWaits(row))
      .flatMap(row => ageSince(row.broadcastAt));
    stats.set(label, {
      unexecuted: escrows.count,
      oldestUnexecutedAgeSeconds: escrows.oldest,
      capped: args.capped.get(label) ?? 0,
      factories: escrowFactoryCount(args.manifest, label),
      refundPending: refundAges.length,
      refundPendingOldestAgeSeconds: refundAges.reduce((oldest, age) => Math.max(oldest, age), 0),
    });
  }
  return stats;
}

function pending(ages: number[], afterSeconds: number): { count: number; oldest: number } {
  const late = ages.filter(age => age > afterSeconds);
  return { count: late.length, oldest: late.reduce((oldest, age) => Math.max(oldest, age), 0) };
}

function escrowFactoryCount(manifest: DeploymentManifest, label: string): number {
  const factories = manifest.deployments
    .filter(entry => entry.label === label)
    .flatMap(entry => ESCROW_FACTORY_FIELDS.map(field => entry[field]?.toLowerCase()))
    .filter(factory => factory !== undefined && factory !== zeroAddress);
  return new Set(factories).size;
}

function sameAddress(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}
