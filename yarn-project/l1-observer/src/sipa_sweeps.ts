import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createLogger } from '@aztec-labs/foundation/log';

import { DepositSubsidyAbi } from '@oxide/l1-contracts/abis/DepositSubsidy.js';
import { ISIPAFactoryAbi } from '@oxide/l1-contracts/abis/ISIPAFactory.js';
import { SIPAAbi } from '@oxide/l1-contracts/abis/SIPA.js';
import {
  MAINNET_CHAIN_ID,
  NATIVE_ETH,
  depositPayoutPerSentFor,
  depositPayoutTokenFor,
} from '@oxide/l1-contracts/deposit_tokens.js';
import { readForwardingTableRow } from '@oxide/l1-contracts/forwarding_table.js';
import { predictSIPA } from '@oxide/l1-contracts/sipa_factory.js';
import {
  MULTICALL3_ADDRESS,
  type SipaDeployCall,
  type SipaSweepTarget,
  decodeSipaSweepOperation,
  decodeSubsidizedDeployAndSweep,
} from '@oxide/l1-contracts/sipa_sweep_operation.js';
import { type BroadcastL1Operation, L1OperationConditionKind } from '@oxide/oxide-lib/l1_operation_calldata.js';

import {
  AbiDecodingDataSizeTooSmallError,
  AbiDecodingZeroDataError,
  type Address,
  BaseError,
  type ContractFunctionParameters,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  ExecutionRevertedError,
  type PublicClient,
  erc20Abi,
  getAddress,
  multicall3Abi,
} from 'viem';

import type { NodesByLabel } from './aztec_node.js';
import {
  type BroadcastTarget,
  type OperationExtractor,
  broadcastTargets,
  extractBroadcastOperations,
  labelsOf,
  manifestBroadcasters,
  pruneProcessedTxs,
  scanBroadcasts,
} from './broadcast_scan.js';
import { type CheckResult, type Deadline, type LabelFailure, labelFailure } from './checks.js';
import { type Deployment, type DeploymentManifest, sipaFactoriesOf } from './deployment_manifest.js';
import { type ReadResult, multicallInChunks } from './multicall.js';
import type { SipaSweepRow, SipaSweepState, SipaSweepStatus, SipaSweepStore } from './sipa_sweep_store.js';

const log = createLogger('oxide:l1-observer:sipa-sweeps');

export interface SipaSweepCheckConfig {
  stuckAfterSeconds: number;
  rowTtlSeconds: number;
}

export interface SipaSweepStats {
  open: number;
  dust: number;
  stranded: number;
  unswept: number;
  oldestUnsweptAgeSeconds: number;
}

export type SipaSweepStatsByLabel = Map<string, SipaSweepStats>;

interface EntryRef {
  label: string;
  sipaFactories: Address[];
  depositSubsidy: Address;
  chainId: bigint;
}

interface Scan {
  client: PublicClient;
  target: BroadcastTarget<EntryRef>;
}

interface Broadcast {
  scan: Scan;
  l2TxHash: string;
  firstSeen: number;
}

interface SettleContext {
  config: SipaSweepCheckConfig;
  nowSeconds: number;
  stranded: Set<string>;
  failures: LabelFailure[];
}

export async function updateSipaSweeps(args: {
  client: PublicClient;
  manifest: DeploymentManifest;
  nodes: NodesByLabel;
  store: SipaSweepStore;
  config: SipaSweepCheckConfig;
  nowSeconds: number;
  extractOperations?: OperationExtractor;
  deadline?: Deadline;
}): Promise<CheckResult<SipaSweepStatsByLabel>> {
  const state = await args.store.load();
  const extract = args.extractOperations ?? extractBroadcastOperations;
  const targets = broadcastTargets(args.manifest, args.nodes, entryRefOf);
  const failures: LabelFailure[] = [];
  for (const target of targets) {
    const scan = { client: args.client, target };
    try {
      await scanBroadcasts(target, state, {
        extract,
        visit: ({ operation, l2TxHash, broadcastAt }) =>
          recordSafely({ scan, l2TxHash, firstSeen: broadcastAt }, operation, state),
        deadline: args.deadline,
      });
    } catch (error) {
      failures.push(...labelsOf([target]).map(label => labelFailure(label, error)));
    }
  }
  pruneProcessedTxs(state, manifestBroadcasters(args.manifest));
  failures.push(
    ...(await settleRows({ client: args.client, state, config: args.config, nowSeconds: args.nowSeconds })),
  );
  if (args.deadline?.expired) {
    throw new Error('check deadline passed before save');
  }
  await args.store.save(state);
  return { value: summarize(state, labelsOf(targets), args), failures };
}

function entryRefOf(deployment: Deployment): EntryRef | undefined {
  const sipaFactories = sipaFactoriesOf(deployment);
  if (sipaFactories.length === 0) {
    log.info(`entry ${deployment.label} has no SIPA factory; the SIPA sweep check skips it`);
    return undefined;
  }
  return {
    label: deployment.label,
    sipaFactories,
    depositSubsidy: deployment.depositSubsidy,
    chainId: BigInt(deployment.chainId),
  };
}

async function recordSafely(
  broadcast: Broadcast,
  operation: BroadcastL1Operation,
  state: SipaSweepState,
): Promise<void> {
  try {
    await recordOperation(broadcast, operation, state);
  } catch (error) {
    if (!isRevertOrJunk(error)) {
      throw error;
    }
    log.error(`recording a sweep of broadcast tx ${broadcast.l2TxHash} failed; the check skips it`, error, {
      event: 'sipa_sweep_record_failed',
      l2TxHash: broadcast.l2TxHash,
    });
  }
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
  const sweep: SipaSweepTarget | undefined =
    decodeSipaSweepOperation(operation) ?? (await subsidizedSweep(broadcast.scan, operation));
  if (sweep === undefined) {
    return;
  }
  const { client } = broadcast.scan;
  const entry = await sweepEntry(broadcast.scan, sweep);
  if (entry === undefined) {
    ignoreSweep(broadcast, sweep, { event: 'sipa_sweep_foreign', why: 'is not for a SIPA of a manifest entry' });
    return;
  }
  const sweepsMainnetEth = entry.chainId === MAINNET_CHAIN_ID && isNativeEth(sweep.token);
  if (!sweepsMainnetEth && !(await hasCode(client, sweep.token))) {
    ignoreSweep(broadcast, sweep, { event: 'sipa_sweep_token_without_code', why: 'names a token without code' });
    return;
  }
  const depositFee = await readSweepCharges(client, sweep, entry.chainId);
  addRow(state, {
    label: entry.label,
    sipa: sweep.sipa,
    token: sweep.token,
    firstSeen: broadcast.firstSeen,
    l2TxHash: broadcast.l2TxHash,
    depositFee: depositFee.toString(),
    status: unfunded ? 'unfunded' : 'sweepable',
  });
}

async function subsidizedSweep(scan: Scan, operation: BroadcastL1Operation): Promise<SipaSweepTarget | undefined> {
  const call = decodeSubsidizedDeployAndSweep(operation);
  const entry =
    call && scan.target.entries.find(candidate => sameAddress(candidate.depositSubsidy, call.depositSubsidy));
  if (call === undefined || entry === undefined) {
    return undefined;
  }
  const args = {
    intentHash: call.intentHash,
    recoveryCommitment: call.recoveryCommitment,
    resweepable: call.resweepable,
  };
  const [listed] = await scan.client.readContract({
    address: call.depositSubsidy,
    abi: DepositSubsidyAbi,
    functionName: '$sweepGasCeilings',
    args: [call.sipaFactory],
  });
  if (!listed) {
    return undefined;
  }
  const sipa = await predictSIPA(scan.client, call.sipaFactory, args);
  return { sipa, token: call.token, deploy: { factory: call.sipaFactory, args } };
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
  const entryOf = (factory: Address) =>
    scan.target.entries.find(candidate => candidate.sipaFactories.some(known => sameAddress(known, factory)));
  if (deploy !== undefined) {
    const entry = entryOf(deploy.factory);
    if (entry === undefined || !(await predictsSipa(scan.client, deploy, sweep.sipa))) {
      return undefined;
    }
    return entry;
  }
  const factory = await unlessReverted(
    scan.client.readContract({ address: sweep.sipa, abi: SIPAAbi, functionName: 'SIPA_FACTORY' }),
  );
  if (factory === undefined) {
    return undefined;
  }
  const entry = entryOf(factory);
  return entry !== undefined && (await isSIPA(scan.client, factory, sweep.sipa)) ? entry : undefined;
}

function isSIPA(client: PublicClient, factory: Address, sipa: Address): Promise<boolean> {
  return client.readContract({ address: factory, abi: ISIPAFactoryAbi, functionName: 'isSIPA', args: [sipa] });
}

async function predictsSipa(client: PublicClient, deploy: SipaDeployCall, sipa: Address): Promise<boolean> {
  return sameAddress(await predictSIPA(client, deploy.factory, deploy.args), sipa);
}

async function hasCode(client: PublicClient, address: Address): Promise<boolean> {
  const code = await client.getCode({ address });
  return code !== undefined && code !== '0x';
}

async function readSweepCharges(client: PublicClient, sweep: SipaSweepTarget, chainId: bigint): Promise<bigint> {
  const routing = await sweepRouting(client, sweep);
  if (routing === undefined) {
    return 0n;
  }
  const sent = EthAddress.fromString(sweep.token);
  const payout = depositPayoutTokenFor(chainId, sent);
  const row = await readForwardingTableRow(client, routing.table, getAddress(payout.toString()), routing.sipaFactory);
  if (row === undefined) {
    return 0n;
  }
  const charges = row.sweepTip + row.beneficiaryFee;
  return charges / depositPayoutPerSentFor(chainId, sent);
}

async function sweepRouting(
  client: PublicClient,
  sweep: SipaSweepTarget,
): Promise<{ table: Address; sipaFactory: Address } | undefined> {
  const { deploy } = sweep;
  try {
    if (deploy !== undefined) {
      const table = await client.readContract({
        address: deploy.factory,
        abi: ISIPAFactoryAbi,
        functionName: 'FORWARDING_TABLE',
      });
      return { table, sipaFactory: deploy.factory };
    }
    const [table, sipaFactory] = await Promise.all([
      client.readContract({ address: sweep.sipa, abi: SIPAAbi, functionName: 'FORWARDING_TABLE' }),
      client.readContract({ address: sweep.sipa, abi: SIPAAbi, functionName: 'SIPA_FACTORY' }),
    ]);
    return { table, sipaFactory };
  } catch (error) {
    if (isRevert(error)) {
      return undefined;
    }
    throw error;
  }
}

async function unlessReverted<T>(read: Promise<T>): Promise<T | undefined> {
  try {
    return await read;
  } catch (error) {
    if (
      error instanceof BaseError &&
      error.walk(
        cause => cause instanceof ContractFunctionRevertedError || cause instanceof ContractFunctionZeroDataError,
      ) !== null
    ) {
      return undefined;
    }
    throw error;
  }
}

function isRevert(error: unknown): boolean {
  return error instanceof BaseError && error.walk(e => e instanceof ContractFunctionRevertedError) !== null;
}

function isRevertOrJunk(error: unknown): boolean {
  return error instanceof BaseError && error.walk(isRevertOrJunkCause) !== null;
}

function isRevertOrJunkCause(error: unknown): boolean {
  return (
    error instanceof ContractFunctionRevertedError ||
    error instanceof ExecutionRevertedError ||
    error instanceof ContractFunctionZeroDataError ||
    error instanceof AbiDecodingZeroDataError ||
    error instanceof AbiDecodingDataSizeTooSmallError ||
    typeof (error as { data?: unknown }).data === 'string'
  );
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

async function settleRows(args: {
  client: PublicClient;
  state: SipaSweepState;
  config: SipaSweepCheckConfig;
  nowSeconds: number;
}): Promise<LabelFailure[]> {
  const { client, state } = args;
  const balances = await multicallInChunks<bigint>(client, state.rows.map(balanceRead));
  const candidates = state.rows.filter((row, index) => row.status !== 'stranded' && aboveFee(row, balances[index]));
  const context: SettleContext = {
    config: args.config,
    nowSeconds: args.nowSeconds,
    stranded: await readStranded(client, candidates),
    failures: [],
  };
  state.rows = state.rows.filter((row, index) => keepRow(row, balances[index], context));
  return context.failures;
}

function balanceRead(row: SipaSweepRow): ContractFunctionParameters {
  if (isNativeEth(row.token)) {
    return { address: MULTICALL3_ADDRESS, abi: multicall3Abi, functionName: 'getEthBalance', args: [row.sipa] };
  }
  return { address: row.token, abi: erc20Abi, functionName: 'balanceOf', args: [row.sipa] };
}

function isNativeEth(token: string): boolean {
  return sameAddress(token, NATIVE_ETH.toString());
}

function aboveFee(row: SipaSweepRow, balance: ReadResult<bigint>): boolean {
  return balance.status === 'success' && balance.result > depositFeeIn(row);
}

async function readStranded(client: PublicClient, rows: SipaSweepRow[]): Promise<Set<string>> {
  const sipas = [...new Set(rows.map(row => row.sipa.toLowerCase()))] as Address[];
  const reads = await multicallInChunks<boolean>(
    client,
    sipas.flatMap(address => [
      { address, abi: SIPAAbi, functionName: 'swept' },
      { address, abi: SIPAAbi, functionName: 'resweepable' },
    ]),
  );
  return new Set(
    sipas.filter((_, index) => {
      const [swept, resweepable] = [reads[2 * index], reads[2 * index + 1]];
      return swept.status === 'success' && swept.result && resweepable.status === 'success' && !resweepable.result;
    }),
  );
}

function keepRow(row: SipaSweepRow, balance: ReadResult<bigint>, context: SettleContext): boolean {
  if (balance.status === 'failure') {
    context.failures.push(labelFailure(row.label, balance.error));
    return true;
  }
  if (balance.result === 0n) {
    return row.status === 'unfunded' && !expired(row, context);
  }
  if (row.status === 'unfunded') {
    row.firstSeen = context.nowSeconds;
  }
  const status = statusOf(row, balance.result, context);
  if (status === 'stranded' && row.status !== 'stranded') {
    log.warn(
      `sipa ${row.sipa} of ${row.label} holds ${row.token} but is swept and not resweepable; only a recovery can move it`,
      {
        event: 'sipa_sweep_stranded',
        sipa: row.sipa,
        token: row.token,
        l2TxHash: row.l2TxHash,
      },
    );
  }
  row.status = status;
  return status === 'sweepable' || !expired(row, context);
}

function statusOf(row: SipaSweepRow, balance: bigint, context: SettleContext): SipaSweepStatus {
  if (balance <= depositFeeIn(row)) {
    return 'dust';
  }
  if (row.status === 'stranded' || context.stranded.has(row.sipa.toLowerCase())) {
    return 'stranded';
  }
  return 'sweepable';
}

function depositFeeIn(row: SipaSweepRow): bigint {
  return BigInt(row.depositFee ?? 0);
}

function expired(row: SipaSweepRow, context: SettleContext): boolean {
  if (context.nowSeconds - row.firstSeen <= context.config.rowTtlSeconds) {
    return false;
  }
  log.warn(`sipa ${row.sipa} of ${row.label} has no sweepable balance of ${row.token} after the row TTL; dropping it`, {
    event: 'sipa_sweep_row_expired',
    sipa: row.sipa,
    token: row.token,
    status: row.status,
    l2TxHash: row.l2TxHash,
  });
  return true;
}

function summarize(
  state: SipaSweepState,
  labels: string[],
  args: { config: SipaSweepCheckConfig; nowSeconds: number },
): SipaSweepStatsByLabel {
  const stats: SipaSweepStatsByLabel = new Map();
  for (const label of labels) {
    const funded = state.rows.filter(row => row.label === label && row.status !== 'unfunded');
    const count = (status: SipaSweepStatus) => funded.filter(row => row.status === status).length;
    const unswept = unsweptAges(funded, args);
    stats.set(label, {
      open: funded.length,
      dust: count('dust'),
      stranded: count('stranded'),
      unswept: unswept.length,
      oldestUnsweptAgeSeconds: oldestOf(unswept),
    });
  }
  return stats;
}

function unsweptAges(rows: SipaSweepRow[], args: { config: SipaSweepCheckConfig; nowSeconds: number }): number[] {
  return rows
    .filter(row => row.status === 'sweepable')
    .map(row => Math.max(args.nowSeconds - row.firstSeen, 0))
    .filter(age => age > args.config.stuckAfterSeconds);
}

function oldestOf(ages: number[]): number {
  return ages.reduce((oldest, age) => Math.max(oldest, age), 0);
}

function sameAddress(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}
