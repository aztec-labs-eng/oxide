import { createLogger } from '@aztec-labs/foundation/log';

import { DepositSubsidyAbi } from '@oxide/l1-contracts/abis/DepositSubsidy.js';
import { MAX_ESCROW_ARGS_SIZE, predictEscrowAddressLocally } from '@oxide/l1-contracts/escrow.js';
import {
  BRIDGE_ESCROW_FACTORY_ABIS,
  SWAP_ESCROW_FACTORY_ABIS,
  classifyL1Operation,
} from '@oxide/l1-contracts/l1_operation_kind.js';
import { type BroadcastL1Operation, L1OperationConditionKind } from '@oxide/oxide-lib/l1_operation_calldata.js';
import { MAX_PRIORITY_FEE_WEI } from '@oxide/oxide-lib/oxide_constants.gen.js';

import {
  type Address,
  BaseError,
  ExecutionRevertedError,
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
  rowTtlSeconds: number;
  unfundedRowTtlSeconds: number;
  lookbackBlocks: number;
}

export interface SwapEscrowStats {
  unexecuted: number;
  oldestUnexecutedAgeSeconds: number;
  capped: number;
  factories: number;
}

export type SwapEscrowStatsByLabel = Map<string, SwapEscrowStats>;

interface Watch {
  target: Address;
  calldata: Hex;
  recipient: Address;
  token: Address;
  threshold: bigint;
  owns: (deployment: Deployment) => boolean;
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

const RUNS = 'runs';

const TIP_BELOW_COST = 'tip below gas cost';

const MAX_ROWS_PER_LABEL = 100;

const UNFUNDED_RANK = 1;

const MAX_PRICE_AGE_SECONDS = 3_600n;

const WEI_PER_ETH = 10n ** 18n;

const PRICE_FEED_ABI = parseAbi([
  'function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)',
  'function decimals() view returns (uint8)',
]);

const SIMULATION_SENDER = '0x000000000000000000000000000000000000dEaD';

const ESCROW_FACTORY_ABI = [...SWAP_ESCROW_FACTORY_ABIS, ...BRIDGE_ESCROW_FACTORY_ABIS].flatMap(abi =>
  abi.filter(item => item.type === 'function' && item.name === 'deployAndExecute'),
);

const WATCHES: Record<TrackedKind, (operation: BroadcastL1Operation) => Watch | undefined> = {
  swap: operation => escrowWatch(operation, ['swapEscrowFactory', 'swapEscrowFactoryV2']),
  bridge: operation => escrowWatch(operation, ['cctpBridgeEscrowFactory', 'acrossBridgeEscrowFactory']),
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
}): Promise<CheckResult<SwapEscrowStatsByLabel>> {
  const state = await args.store.load();
  const targets = broadcastTargets(args.manifest, args.nodes, deployment => deployment);
  const failures = await scanTargets(args, state, targets);
  pruneProcessedTxs(state, manifestBroadcasters(args.manifest));
  const labels = new Set(args.manifest.deployments.map(deployment => deployment.label));
  state.rows = state.rows.filter(row => labels.has(row.label));
  const context = { ...args.config, nowSeconds: args.nowSeconds, deployments: args.manifest.deployments };
  failures.push(...(await settleRows(args.client, state, context)));
  const capped = capRows(state);
  if (args.deadline?.expired) {
    throw new Error('check deadline passed before save');
  }
  await args.store.save(state);
  return { value: summarize(state, labelsOf(targets), { ...args, capped }), failures };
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
  const entry = scan.target.entries.find(watch.owns);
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

function calldataOf(operation: BroadcastL1Operation): Hex {
  return `0x${operation.calldata.toString('hex')}`;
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
  context: SettleContext,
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
      row.failingSince ??= context.nowSeconds;
      return !expired(row, context.nowSeconds - row.failingSince, context.rowTtlSeconds);
    }
    delete row.failingSince;
    return keepRow(row, balance.result, context);
  });
  failures.push(...(await simulateStuck(client, state.rows, context)));
  state.rows = state.rows.filter(
    row => row.fundedAt === undefined || !expired(row, context.nowSeconds - row.fundedAt, context.rowTtlSeconds),
  );
  return failures;
}

async function simulateStuck(
  client: PublicClient,
  rows: TrackedOperationRow[],
  context: SettleContext,
): Promise<LabelFailure[]> {
  const stuck = rows.filter(row => isStuck(row, context));
  if (stuck.length === 0) {
    return [];
  }
  const [pricing, results] = await Promise.all([
    readPricing(client, pricedDeployments(context.deployments, stuck)),
    Promise.allSettled(stuck.map(row => simulate(client, row))),
  ]);
  return stuck.flatMap((row, index) => {
    const result = results[index];
    if (result.status === 'rejected') {
      return [labelFailure(row.label, result.reason)];
    }
    noteSimulation(row, outcomeOf(row, result.value, pricing));
    return [];
  });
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
    const prices = await Promise.all(deployments.map(entry => readTokenWeiPerEth(client, entry, block.timestamp)));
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

async function readTokenWeiPerEth(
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
    const [[, answer, , updatedAt], feedDecimals] = await Promise.all([
      client.readContract({ address: feed, abi: PRICE_FEED_ABI, functionName: 'latestRoundData' }),
      client.readContract({ address: feed, abi: PRICE_FEED_ABI, functionName: 'decimals' }),
    ]);
    if (answer <= 0n || updatedAt > nowSeconds || nowSeconds - updatedAt > MAX_PRICE_AGE_SECONDS) {
      throw new Error(`the price feed ${feed} answer is not positive or is stale`);
    }
    return (answer * 10n ** BigInt(tokenDecimals)) / 10n ** BigInt(feedDecimals);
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
  return typeof data === 'string' ? data.slice(0, 10) : 'execution reverted';
}

function noteSimulation(row: TrackedOperationRow, simulation: string): void {
  if (simulation !== RUNS && simulation !== row.simulation) {
    log.warn(
      `${row.kind} operation for ${row.recipient} of ${row.label} does not run (${simulation}); it does not count`,
      {
        event: 'tracked_operation_reverts',
        recipient: row.recipient,
        revert: simulation,
        l2TxHash: row.l2TxHash,
      },
    );
  }
  row.simulation = simulation;
}

function isStuck(row: TrackedOperationRow, context: SettleContext): boolean {
  return row.fundedAt !== undefined && context.nowSeconds - row.fundedAt > context.stuckAfterSeconds;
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
  log.warn(`${row.kind} recipient ${row.recipient} of ${row.label} did not settle within the row TTL; dropping it`, {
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
  args: {
    config: TrackedOperationCheckConfig;
    nowSeconds: number;
    capped: Map<string, number>;
    manifest: DeploymentManifest;
  },
): SwapEscrowStatsByLabel {
  const stats: SwapEscrowStatsByLabel = new Map();
  for (const label of labels) {
    const ages = state.rows
      .filter(row => row.label === label && SWAP_ESCROW_KINDS.includes(row.kind) && row.simulation === RUNS)
      .flatMap(row => (row.fundedAt === undefined ? [] : [Math.max(args.nowSeconds - row.fundedAt, 0)]))
      .filter(age => age > args.config.stuckAfterSeconds);
    stats.set(label, {
      unexecuted: ages.length,
      oldestUnexecutedAgeSeconds: ages.reduce((oldest, age) => Math.max(oldest, age), 0),
      capped: args.capped.get(label) ?? 0,
      factories: escrowFactoryCount(args.manifest, label),
    });
  }
  return stats;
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
