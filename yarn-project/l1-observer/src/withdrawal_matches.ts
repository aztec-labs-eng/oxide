import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';

import type { S3Client } from '@aws-sdk/client-s3';
import type { Address, PublicClient } from 'viem';

import { type NodesByLabel, type ObserverNode, readBlock } from './aztec_node.js';
import { type CheckResult, type Deadline, settleLabels } from './checks.js';
import type { Deployment, DeploymentManifest } from './deployment_manifest.js';
import { WITHDRAWAL_FLOW, WITHDRAWAL_OR_REFUND_EVENT } from './l1_events.js';
import { type S3Location, S3StateStore, type StateStore } from './s3_state_store.js';
import { readInitiationLogs, toInitiatedWithdrawals } from './withdrawals.js';

const STATE_SCHEMA_VERSION = 1;
const MAX_L1_BLOCKS_PER_RUN = 2_000;
const BURN_TTL_SECONDS = 1_209_600;

export interface WithdrawalMatchState {
  schemaVersion: typeof STATE_SCHEMA_VERSION;
  l1BlockByLabel: Record<string, number>;
  l2BlockByToken: Record<string, number>;
  burns: Record<string, number>;
}

export type WithdrawalMatchStore = StateStore<WithdrawalMatchState>;

export function emptyWithdrawalMatchState(): WithdrawalMatchState {
  return { schemaVersion: STATE_SCHEMA_VERSION, l1BlockByLabel: {}, l2BlockByToken: {}, burns: {} };
}

export function parseWithdrawalMatchState(raw: string, where: string): WithdrawalMatchState {
  const state = JSON.parse(raw) as Partial<WithdrawalMatchState> | null;
  const records = [state?.l1BlockByLabel, state?.l2BlockByToken, state?.burns];
  if (state?.schemaVersion !== STATE_SCHEMA_VERSION || !records.every(isRecord)) {
    throw new Error(`${where} is not a version ${STATE_SCHEMA_VERSION} withdrawal match state`);
  }
  return state as WithdrawalMatchState;
}

export class S3WithdrawalMatchStore extends S3StateStore<WithdrawalMatchState> {
  constructor(location: S3Location, s3: Pick<S3Client, 'send'>) {
    super(location, s3, { empty: emptyWithdrawalMatchState, parse: parseWithdrawalMatchState });
  }
}

interface MatchContext {
  client: PublicClient;
  state: WithdrawalMatchState;
  lookbackBlocks: number;
  nowSeconds: number;
  finalized: number;
}

export async function updateWithdrawalMatches(args: {
  client: PublicClient;
  manifest: DeploymentManifest;
  nodes: NodesByLabel;
  store: WithdrawalMatchStore;
  lookbackBlocks: number;
  nowSeconds: number;
  deadline?: Deadline;
}): Promise<CheckResult<Map<string, number>>> {
  const [state, finalized] = await Promise.all([args.store.load(), args.client.getBlock({ blockTag: 'finalized' })]);
  const context = { ...args, state, finalized: Number(finalized.number) };
  const byLabel = new Map<string, Deployment[]>();
  for (const deployment of args.manifest.deployments.filter(entry => args.nodes.has(entry.label))) {
    byLabel.set(deployment.label, [...(byLabel.get(deployment.label) ?? []), deployment]);
  }
  const result = await settleLabels(
    [...byLabel].map(([label, deployments]) => ({
      labels: [label],
      run: () => matchLabel(context, args.nodes.get(label)!, deployments),
    })),
  );
  for (const [id, timestamp] of Object.entries(state.burns)) {
    if (args.nowSeconds - timestamp > BURN_TTL_SECONDS) {
      delete state.burns[id];
    }
  }
  if (args.deadline?.expired) {
    throw new Error('check deadline passed before save');
  }
  await args.store.save(state);
  return result;
}

async function matchLabel(context: MatchContext, node: ObserverNode, deployments: Deployment[]): Promise<number> {
  const proven = (await readBlock(node, 'proven')).blockNumber;
  for (const { l2Token } of deployments) {
    await scanBurns(context, node, { l2Token, proven });
  }
  return matchClaims(context, deployments[0].label, [...new Set(deployments.map(entry => entry.portal))]);
}

async function scanBurns(context: MatchContext, node: ObserverNode, args: { l2Token: string; proven: number }) {
  const { state, nowSeconds } = context;
  const fromBlock = (state.l2BlockByToken[args.l2Token] ?? Math.max(args.proven - context.lookbackBlocks, 0)) + 1;
  if (fromBlock <= args.proven) {
    const token = AztecAddress.fromStringUnsafe(args.l2Token);
    const logs = await readInitiationLogs(node, token, { fromBlock, toBlock: args.proven + 1 });
    for (const burn of logs.flatMap(entry => toInitiatedWithdrawals(entry, nowSeconds))) {
      state.burns[burn.withdrawalId.toLowerCase()] = nowSeconds - burn.ageSeconds;
    }
  }
  state.l2BlockByToken[args.l2Token] = args.proven;
}

async function matchClaims(context: MatchContext, label: string, portals: Address[]): Promise<number> {
  const { state, finalized } = context;
  const last = state.l1BlockByLabel[label];
  if (last === undefined || last >= finalized) {
    state.l1BlockByLabel[label] = last ?? finalized;
    return 0;
  }
  const toBlock = Math.min(last + MAX_L1_BLOCKS_PER_RUN, finalized);
  const logs = await context.client.getLogs({
    address: portals,
    event: WITHDRAWAL_OR_REFUND_EVENT,
    fromBlock: BigInt(last + 1),
    toBlock: BigInt(toBlock),
    strict: true,
  });
  let unmatched = 0;
  for (const log of logs.filter(entry => entry.args.flow === WITHDRAWAL_FLOW)) {
    const id = log.args.nullifier.toLowerCase();
    unmatched += id in state.burns ? 0 : 1;
    delete state.burns[id];
  }
  state.l1BlockByLabel[label] = toBlock;
  return unmatched;
}

function isRecord(value: unknown): value is Record<string, number> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
