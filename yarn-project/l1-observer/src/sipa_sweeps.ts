import { BlockNumber } from '@aztec/foundation/branded-types';
import { EthAddress } from '@aztec/foundation/eth-address';
import { createLogger } from '@aztec/foundation/log';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { type LogResult, type Tag, queryAllPublicLogsByTags } from '@aztec/stdlib/logs';
import type { Tx } from '@aztec/stdlib/tx';

import { SIPAAbi } from '@oxide/l1-contracts/abis/SIPA.js';
import { SIPAFactoryAbi } from '@oxide/l1-contracts/abis/SIPAFactory.js';
import { depositTokensFor } from '@oxide/l1-contracts/deposit_tokens.js';
import { predictSIPA, readSIPAImplementation } from '@oxide/l1-contracts/sipa_factory.js';
import {
  type SipaDeployCall,
  type SipaSweepTarget,
  decodeSipaSweepOperation,
  decodeSubsidizedDeployAndSweep,
} from '@oxide/l1-contracts/sipa_sweep_operation.js';
import {
  type BroadcastL1Operation,
  L1OperationConditionKind,
  extractL1Operations,
  l1OperationEventSelector,
  l1OperationLogTag,
} from '@oxide/oxide-lib/l1_operation_calldata.js';

import { type Address, type PublicClient, erc20Abi, getAddress, zeroAddress } from 'viem';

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

export type OperationExtractor = (tx: Tx, broadcaster: AztecAddress) => Promise<BroadcastL1Operation[]>;

interface EntryRef {
  label: string;
  sipaFactory: Address;
  portal: Address;
  depositSubsidy: Address;
  rollupVersion: bigint;
  chainId: bigint;
  token: Address;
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
}): Promise<CheckResult<SipaSweepStatsByLabel>> {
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
  await watchEveryDepositToken(args.client, state, targets);
  const settlement = await settleRows({ client: args.client, state, config: args.config, nowSeconds: args.nowSeconds });
  failures.push(...settlement.failures);
  await args.store.save(state);
  const labels = targets
    .flatMap(target => target.entries.map(entry => entry.label))
    .filter(label => !settlement.unknown.has(label));
  return {
    value: summarize(state, labels, { config: args.config, nowSeconds: args.nowSeconds, dust: settlement.dust }),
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
      portal: deployment.portal,
      depositSubsidy: deployment.depositSubsidy,
      rollupVersion: BigInt(deployment.rollupVersion),
      chainId: BigInt(deployment.chainId),
      token: deployment.token,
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
  const sweep = decodeSipaSweepOperation(operation) ?? (await subsidizedSweep(broadcast.scan, operation));
  if (sweep === undefined) {
    return;
  }
  const { client } = broadcast.scan;
  const entry = await sweepEntry(broadcast.scan, sweep);
  if (entry === undefined) {
    ignoreSweep(broadcast, sweep, { event: 'sipa_sweep_foreign', why: 'is not for a SIPA of a manifest entry' });
    return;
  }
  if (!(await hasCode(client, sweep.token))) {
    ignoreSweep(broadcast, sweep, { event: 'sipa_sweep_token_without_code', why: 'names a token without code' });
    return;
  }
  const depositFee = await readDepositFee(client, sweep);
  addRow(state, {
    label: entry.label,
    sipa: sweep.sipa,
    token: sweep.token,
    firstSeen: broadcast.firstSeen,
    l2TxHash: broadcast.l2TxHash,
    depositFee: (await feeIn(client, depositFee, { from: entry.token, to: sweep.token })).toString(),
    ...(unfunded ? { unfunded } : {}),
  });
}

async function watchEveryDepositToken(client: PublicClient, state: SipaSweepState, targets: BroadcastTarget[]) {
  const entries = targets.flatMap(target => target.entries);
  for (const row of [...state.rows]) {
    const entry = entries.find(candidate => candidate.label === row.label);
    if (entry === undefined) {
      continue;
    }
    for (const token of depositTokensFor(entry.chainId, EthAddress.fromString(entry.token))) {
      const address = getAddress(token.toString());
      if (!state.rows.some(existing => existing.sipa === row.sipa && sameAddress(existing.token, address))) {
        const depositFee = await feeIn(client, BigInt(row.depositFee ?? 0), { from: row.token, to: address });
        state.rows.push({ ...row, token: address, depositFee: depositFee.toString(), unfunded: true });
      }
    }
  }
}

async function feeIn(client: PublicClient, fee: bigint, tokens: { from: Address; to: Address }): Promise<bigint> {
  const { from, to } = tokens;
  if (sameAddress(from, to)) {
    return fee;
  }
  const [fromDecimals, toDecimals] = await Promise.all(
    [from, to].map(address => client.readContract({ address, abi: erc20Abi, functionName: 'decimals' })),
  );
  return toDecimals >= fromDecimals
    ? fee * 10n ** BigInt(toDecimals - fromDecimals)
    : fee / 10n ** BigInt(fromDecimals - toDecimals);
}

async function subsidizedSweep(scan: Scan, operation: BroadcastL1Operation): Promise<SipaSweepTarget | undefined> {
  const call = decodeSubsidizedDeployAndSweep(operation);
  const entry =
    call && scan.target.entries.find(candidate => sameAddress(candidate.depositSubsidy, call.depositSubsidy));
  if (call === undefined || entry === undefined) {
    return undefined;
  }
  const implementation = await readSIPAImplementation(scan.client, entry.sipaFactory, entry.portal, call.intent);
  if (sameAddress(implementation, zeroAddress)) {
    return undefined;
  }
  const args = {
    implementation,
    intentHash: call.intentHash,
    recoveryCommitment: call.recoveryCommitment,
    rollupVersion: entry.rollupVersion,
    resweepable: call.resweepable,
  };
  const sipa = await predictSIPA(
    scan.client,
    entry.sipaFactory,
    implementation,
    args.intentHash,
    args.recoveryCommitment,
    args.rollupVersion,
    args.resweepable,
  );
  return { sipa, token: call.token, deploy: { factory: entry.sipaFactory, args } };
}

function ignoreSweep(broadcast: Broadcast, sweep: SipaSweepTarget, reason: { event: string; why: string }): void {
  log.warn(`sweep of ${sweep.sipa} ${reason.why}; the SIPA sweep check ignores it`, {
    event: reason.event,
    sipa: sweep.sipa,
    token: sweep.token,
    l2TxHash: broadcast.l2TxHash,
  });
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
  return `${row.sipa}:${row.token}`.toLowerCase();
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
      args.client.readContract({ address: row.token, abi: erc20Abi, functionName: 'balanceOf', args: [row.sipa] }),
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
    context.settlement.unknown.add(row.label);
    return true;
  }
  if (balance.value === 0n) {
    return row.unfunded === true && !expired(row, context);
  }
  if (row.unfunded === true) {
    delete row.unfunded;
    row.firstSeen = context.nowSeconds;
  }
  if (balance.value <= BigInt(row.depositFee ?? 0)) {
    context.settlement.dust.add(rowKey(row));
    return !expired(row, context);
  }
  return true;
}

function expired(row: SipaSweepRow, context: SettleContext): boolean {
  if (context.nowSeconds - row.firstSeen <= context.config.rowTtlSeconds) {
    return false;
  }
  log.warn(`sipa ${row.sipa} of ${row.label} has no sweepable balance of ${row.token} after the row TTL; dropping it`, {
    event: 'sipa_sweep_row_expired',
    sipa: row.sipa,
    token: row.token,
    l2TxHash: row.l2TxHash,
  });
  return true;
}

function summarize(
  state: SipaSweepState,
  labels: string[],
  args: { config: SipaSweepCheckConfig; nowSeconds: number; dust: Set<string> },
): SipaSweepStatsByLabel {
  const stats: SipaSweepStatsByLabel = new Map();
  for (const label of labels) {
    const funded = state.rows.filter(row => row.label === label && row.unfunded !== true);
    const sweepable = funded.filter(row => !args.dust.has(rowKey(row)));
    const ages = sweepable.map(row => Math.max(args.nowSeconds - row.firstSeen, 0));
    const unswept = ages.filter(age => age > args.config.stuckAfterSeconds);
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
