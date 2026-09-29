import { BlockNumber } from '@aztec/foundation/branded-types';
import { createLogger } from '@aztec/foundation/log';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { type LogResult, type Tag, queryAllPublicLogsByTags } from '@aztec/stdlib/logs';
import type { Tx } from '@aztec/stdlib/tx';

import { SIPAAbi } from '@oxide/l1-contracts/abis/SIPA.js';
import { SIPAFactoryAbi } from '@oxide/l1-contracts/abis/SIPAFactory.js';
import {
  type SipaDeployCall,
  type SipaSweepTarget,
  decodeSipaSweepOperation,
} from '@oxide/l1-contracts/sipa_sweep_operation.js';
import { decodeSwapEscrowDeploy, predictSwapEscrowAddressLocally } from '@oxide/l1-contracts/swap_on_withdraw.js';
import {
  type BroadcastL1Operation,
  L1OperationConditionKind,
  extractL1Operations,
  l1OperationEventSelector,
  l1OperationLogTag,
} from '@oxide/oxide-lib/l1_operation_calldata.js';

import { type Address, type PublicClient, erc20Abi, getAddress } from 'viem';

import { type NodesByLabel, type ObserverNode, readBlock } from './aztec_node.js';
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
  dust: number;
  unswept: number;
  oldestUnsweptAgeSeconds: number;
}

export type SipaSweepStatsByLabel = Map<string, SipaSweepStats>;

export interface BroadcastStats {
  sweeps: SipaSweepStatsByLabel;
  swaps: SipaSweepStatsByLabel;
}

export type OperationExtractor = (tx: Tx, broadcaster: AztecAddress) => Promise<BroadcastL1Operation[]>;

type RowKind = 'sipa' | 'swap';

type Candidate = Omit<SipaSweepRow, 'firstSeen' | 'l2TxHash'>;

interface EntryRef {
  label: string;
  sipaFactory: Address;
  swapEscrowFactory?: Address;
}

interface BroadcastTarget {
  broadcaster: AztecAddress;
  node: ObserverNode;
  entries: EntryRef[];
}

interface Scan {
  client: PublicClient;
  target: BroadcastTarget;
  tag: Tag;
  extract: OperationExtractor;
  proven: number;
}

interface Broadcast {
  scan: Scan;
  l2TxHash: string;
  firstSeen: number;
}

interface Settlement {
  failures: LabelFailure[];
  dust: Set<string>;
  unknown: Set<string>;
}

interface SettleContext {
  config: SipaSweepCheckConfig;
  nowSeconds: number;
  settlement: Settlement;
}

export async function updateSipaSweeps(args: {
  client: PublicClient;
  manifest: DeploymentManifest;
  nodes: NodesByLabel;
  store: SipaSweepStore;
  config: SipaSweepCheckConfig;
  nowSeconds: number;
  extractOperations?: OperationExtractor;
}): Promise<CheckResult<BroadcastStats>> {
  const state = await args.store.load();
  const tag = await l1OperationLogTag();
  const extract = args.extractOperations ?? extractBroadcastOperations;
  const targets = broadcastTargets(args.manifest, args.nodes);
  const failures: LabelFailure[] = [];
  for (const target of targets) {
    try {
      await discoverSweeps({ client: args.client, target, tag, extract }, state);
    } catch (error) {
      failures.push(...target.entries.map(entry => labelFailure(entry.label, error)));
    }
  }
  pruneProcessedTxs(state);
  const settlement = await settleRows({ client: args.client, state, config: args.config, nowSeconds: args.nowSeconds });
  failures.push(...settlement.failures);
  await args.store.save(state);
  const labels = targets.flatMap(target => target.entries.map(entry => entry.label));
  return {
    value: summarize(state, labels, { config: args.config, nowSeconds: args.nowSeconds, settlement }),
    failures,
  };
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
    const entry = {
      label: deployment.label,
      sipaFactory: deployment.sipaFactory,
      swapEscrowFactory: deployment.swapEscrowFactory,
    };
    const target = targets.find(candidate => candidate.broadcaster.equals(broadcaster));
    if (target === undefined) {
      targets.push({ broadcaster, node, entries: [entry] });
    } else {
      target.entries.push(entry);
    }
  }
  return targets;
}

async function discoverSweeps(base: Omit<Scan, 'proven'>, state: SipaSweepState): Promise<void> {
  const { node, broadcaster } = base.target;
  const key = broadcaster.toString();
  const [head, proven] = (await Promise.all([readBlock(node, 'proposed'), readBlock(node, 'proven')])).map(
    block => block.blockNumber,
  );
  const scan: Scan = { ...base, proven };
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
  const { broadcaster, node } = scan.target;
  const tx = await node.getTxByHash(entry.txHash);
  if (tx === undefined && entry.blockNumber > scan.proven) {
    log.info(`broadcast tx ${l2TxHash} is not available yet; the next run reads it again`);
    return;
  }
  if (tx === undefined) {
    log.warn('broadcast tx no longer held by the node; its sweep payload is unrecoverable', {
      event: 'l1_operation_tx_unavailable',
      l2TxHash,
      l2BlockNumber: entry.blockNumber,
    });
  } else {
    const broadcast = { scan, l2TxHash, firstSeen: Number(entry.blockTimestamp) };
    for (const operation of await scan.extract(tx, broadcaster)) {
      await recordOperation(broadcast, operation, state);
    }
  }
  state.processedTxs[l2TxHash] = entry.blockNumber;
}

async function recordOperation(
  broadcast: Broadcast,
  operation: BroadcastL1Operation,
  state: SipaSweepState,
): Promise<void> {
  const unfunded = awaitsFunding(operation);
  if (unfunded === undefined) {
    return;
  }
  const sweep = decodeSipaSweepOperation(operation);
  const candidate =
    sweep !== undefined ? await sipaCandidate(broadcast, sweep, unfunded) : await swapCandidate(broadcast, operation);
  if (candidate !== undefined) {
    addRow(state, { ...candidate, firstSeen: broadcast.firstSeen, l2TxHash: broadcast.l2TxHash });
  }
}

function awaitsFunding(operation: BroadcastL1Operation): boolean | undefined {
  switch (operation.condition.kind) {
    case L1OperationConditionKind.Immediate:
      return false;
    case L1OperationConditionKind.Balance:
      return true;
    default:
      return undefined;
  }
}

async function sipaCandidate(
  broadcast: Broadcast,
  sweep: SipaSweepTarget,
  unfunded: boolean,
): Promise<Candidate | undefined> {
  const { client } = broadcast.scan;
  const entry = await sweepEntry(broadcast.scan, sweep);
  if (entry === undefined) {
    ignoreOperation(broadcast, sweep.sipa, {
      event: 'sipa_sweep_foreign',
      why: 'is not for a SIPA of a manifest entry',
    });
    return undefined;
  }
  if (!(await hasCode(client, sweep.token))) {
    ignoreOperation(broadcast, sweep.sipa, {
      event: 'sipa_sweep_token_without_code',
      why: 'names a token without code',
    });
    return undefined;
  }
  const floor = await readDepositFee(client, sweep);
  return {
    label: entry.label,
    holder: sweep.sipa,
    token: sweep.token,
    floor: floor.toString(),
    ...(unfunded ? { unfunded } : {}),
  };
}

async function swapCandidate(broadcast: Broadcast, operation: BroadcastL1Operation): Promise<Candidate | undefined> {
  const factory = operation.target.toString();
  const entry = broadcast.scan.target.entries.find(
    candidate => candidate.swapEscrowFactory !== undefined && sameAddress(candidate.swapEscrowFactory, factory),
  );
  if (entry?.swapEscrowFactory === undefined || operation.condition.kind !== L1OperationConditionKind.Balance) {
    return undefined;
  }
  const escrow = getAddress(operation.condition.recipient.toString());
  const token = getAddress(operation.condition.token.toString());
  const args = decodeSwapEscrowDeploy(`0x${operation.calldata.toString('hex')}`);
  if (args === undefined || !sameAddress(predictSwapEscrowAddressLocally(entry.swapEscrowFactory, args), escrow)) {
    ignoreOperation(broadcast, escrow, {
      event: 'swap_foreign',
      why: 'does not deploy the escrow its condition names',
    });
    return undefined;
  }
  if (!(await hasCode(broadcast.scan.client, token))) {
    ignoreOperation(broadcast, escrow, { event: 'swap_token_without_code', why: 'names a token without code' });
    return undefined;
  }
  return { kind: 'swap', label: entry.label, holder: escrow, token, floor: args.relayerTip.toString(), unfunded: true };
}

function ignoreOperation(broadcast: Broadcast, holder: Address, reason: { event: string; why: string }): void {
  log.warn(`operation for ${holder} ${reason.why}; the check ignores it`, {
    event: reason.event,
    holder,
    l2TxHash: broadcast.l2TxHash,
  });
}

async function sweepEntry(scan: Scan, sweep: SipaSweepTarget): Promise<EntryRef | undefined> {
  const { deploy } = sweep;
  if (deploy !== undefined) {
    const entry = scan.target.entries.find(candidate => sameAddress(candidate.sipaFactory, deploy.factory));
    if (entry === undefined || !(await predictsSipa(scan.client, deploy, sweep.sipa))) {
      return undefined;
    }
    return entry;
  }
  for (const entry of scan.target.entries) {
    if (await isBlessed(scan.client, entry.sipaFactory, sweep.sipa)) {
      return entry;
    }
  }
  return undefined;
}

function isBlessed(client: PublicClient, factory: Address, sipa: Address): Promise<boolean> {
  return client.readContract({ address: factory, abi: SIPAFactoryAbi, functionName: 'isBlessed', args: [sipa] });
}

async function predictsSipa(client: PublicClient, deploy: SipaDeployCall, sipa: Address): Promise<boolean> {
  const { implementation, intentHash, recoveryCommitment, rollupVersion, resweepable } = deploy.args;
  const predicted = await client.readContract({
    address: deploy.factory,
    abi: SIPAFactoryAbi,
    functionName: 'predictSIPA',
    args: [implementation, intentHash, recoveryCommitment, rollupVersion, resweepable],
  });
  return sameAddress(predicted, sipa);
}

async function hasCode(client: PublicClient, address: Address): Promise<boolean> {
  const code = await client.getCode({ address });
  return code !== undefined && code !== '0x';
}

function readDepositFee(client: PublicClient, sweep: SipaSweepTarget): Promise<bigint> {
  const address = sweep.deploy?.args.implementation ?? sweep.sipa;
  return client.readContract({ address, abi: SIPAAbi, functionName: 'depositFee' });
}

function addRow(state: SipaSweepState, row: SipaSweepRow): void {
  const key = rowKey(row);
  if (!state.rows.some(existing => rowKey(existing) === key)) {
    state.rows.push(row);
  }
}

function rowKey(row: SipaSweepRow): string {
  return `${row.holder}:${row.token}`.toLowerCase();
}

function rowKind(row: SipaSweepRow): RowKind {
  return row.kind ?? 'sipa';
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
}): Promise<Settlement> {
  const { state } = args;
  const balances = await Promise.allSettled(
    state.rows.map(row =>
      args.client.readContract({ address: row.token, abi: erc20Abi, functionName: 'balanceOf', args: [row.holder] }),
    ),
  );
  const settlement: Settlement = { failures: [], dust: new Set(), unknown: new Set() };
  const context: SettleContext = { config: args.config, nowSeconds: args.nowSeconds, settlement };
  state.rows = state.rows.filter((row, index) => keepRow(row, balances[index], context));
  return settlement;
}

function keepRow(row: SipaSweepRow, balance: PromiseSettledResult<bigint>, context: SettleContext): boolean {
  if (balance.status === 'rejected') {
    context.settlement.failures.push(labelFailure(row.label, balance.reason));
    context.settlement.unknown.add(`${row.label}:${rowKind(row)}`);
    return true;
  }
  if (balance.value === 0n) {
    return row.unfunded === true && !expired(row, context);
  }
  if (row.unfunded === true) {
    delete row.unfunded;
    row.firstSeen = context.nowSeconds;
  }
  if (balance.value <= BigInt(row.floor ?? 0)) {
    context.settlement.dust.add(rowKey(row));
    return !expired(row, context);
  }
  return true;
}

function expired(row: SipaSweepRow, context: SettleContext): boolean {
  if (context.nowSeconds - row.firstSeen <= context.config.rowTtlSeconds) {
    return false;
  }
  log.warn(`${rowKind(row)} ${row.holder} of ${row.label} has no sweepable balance of ${row.token} after the row TTL`, {
    event: 'sipa_sweep_row_expired',
    holder: row.holder,
    token: row.token,
    l2TxHash: row.l2TxHash,
  });
  return true;
}

function summarize(state: SipaSweepState, labels: string[], context: SettleContext): BroadcastStats {
  const byKind = (kind: RowKind) =>
    summarizeRows(
      state.rows.filter(row => rowKind(row) === kind),
      labels.filter(label => !context.settlement.unknown.has(`${label}:${kind}`)),
      context,
    );
  return { sweeps: byKind('sipa'), swaps: byKind('swap') };
}

function summarizeRows(rows: SipaSweepRow[], labels: string[], context: SettleContext): SipaSweepStatsByLabel {
  const stats: SipaSweepStatsByLabel = new Map();
  for (const label of labels) {
    const funded = rows.filter(row => row.label === label && row.unfunded !== true);
    const sweepable = funded.filter(row => !context.settlement.dust.has(rowKey(row)));
    const ages = sweepable.map(row => Math.max(context.nowSeconds - row.firstSeen, 0));
    const unswept = ages.filter(age => age > context.config.stuckAfterSeconds);
    stats.set(label, {
      open: funded.length,
      dust: funded.length - sweepable.length,
      unswept: unswept.length,
      oldestUnsweptAgeSeconds: unswept.reduce((oldest, age) => Math.max(oldest, age), 0),
    });
  }
  return stats;
}

function sameAddress(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}
