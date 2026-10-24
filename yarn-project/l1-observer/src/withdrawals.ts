import { BlockNumber, CheckpointNumber } from '@aztec/foundation/branded-types';
import { EthAddress } from '@aztec/foundation/eth-address';
import { createLogger } from '@aztec/foundation/log';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { type LogResult, SiloedTag, queryAllPrivateLogsByTags } from '@aztec/stdlib/logs';

import { OxidePortalAbi } from '@oxide/l1-contracts/abis/OxidePortal.js';
import {
  computeSiloedWithdrawalTag,
  computeWithdrawalId,
  computeWithdrawalMessageHash,
  decodePublishedWithdrawal,
} from '@oxide/oxide-lib/published_withdrawal.js';

import { type Address, type Hex, type PublicClient, getAddress } from 'viem';

import { type NodesByLabel, type ObserverNode, readBlock } from './aztec_node.js';
import { readClaimableUnclaimed } from './checkpoint_proofs.js';
import { type CheckResult, type LabelFailure, labelFailure, settleLabels } from './checks.js';
import type { Deployment, DeploymentManifest } from './deployment_manifest.js';
import type { ClaimedWithdrawal, DeferredClaim } from './l1_events.js';
import { multicallInChunks, resultOf } from './multicall.js';

const log = createLogger('oxide:l1-observer:withdrawals');
const MAX_DEFERRED_CLAIMS = 8;
const MAX_CLAIM_ATTEMPTS = 12;

export interface WithdrawalCheckConfig {
  lookbackBlocks: number;
  stuckAfterSeconds: number;
}

export interface WithdrawalBacklog {
  count: number;
  oldestAgeSeconds: number;
}

export interface UnclaimedWithdrawals {
  unclaimed: WithdrawalBacklog & { volume: bigint };
  claimableUnclaimed?: WithdrawalBacklog;
  unproven?: WithdrawalBacklog;
  initiated: Set<string>;
}

export type UnclaimedWithdrawalsByLabel = Map<string, UnclaimedWithdrawals>;

interface EntryTarget {
  client: PublicClient;
  node: ObserverNode;
  deployment: Deployment;
  failures: LabelFailure[];
}

interface MessageContext {
  l2Token: AztecAddress;
  portal: EthAddress;
  rollupVersion: bigint;
  chainId: bigint;
}

interface Burn {
  withdrawalId: Hex;
  amount: bigint;
  blockNumber: number;
  ageSeconds: number;
}

export async function readUnclaimedWithdrawals(args: {
  client: PublicClient;
  manifest: DeploymentManifest;
  nodes: NodesByLabel;
  config: WithdrawalCheckConfig;
  nowSeconds: number;
}): Promise<CheckResult<UnclaimedWithdrawalsByLabel>> {
  const failures: LabelFailure[] = [];
  const deployments = args.manifest.deployments.filter(deployment => args.nodes.has(deployment.label));
  const result = await settleLabels(
    deployments.map(deployment => ({
      labels: [deployment.label],
      run: () =>
        readEntry(
          { client: args.client, node: args.nodes.get(deployment.label)!, deployment, failures },
          args.config,
          args.nowSeconds,
        ),
    })),
  );
  return { value: result.value, failures: [...result.failures, ...failures] };
}

async function readEntry(
  target: EntryTarget,
  config: WithdrawalCheckConfig,
  nowSeconds: number,
): Promise<UnclaimedWithdrawals> {
  const { node, deployment } = target;
  const context = messageContext(deployment);
  const range = await readScanRange(target);
  const logs = await readBurnLogs(node, context.l2Token, {
    fromBlock: Math.max(range.provenEnd - config.lookbackBlocks + 1, 1),
    toBlock: range.scanEnd + 1,
  });
  const burns = logs.map(entry => toBurn(entry, context, nowSeconds));
  const proven = burns.filter(burn => burn.blockNumber <= range.provenEnd);
  const spent = await readSpent(target.client, deployment, proven);
  const stuck = proven.filter((burn, index) => !spent[index] && burn.ageSeconds > config.stuckAfterSeconds);
  return {
    unclaimed: {
      ...backlog(stuck.map(burn => burn.ageSeconds)),
      volume: stuck.reduce((total, burn) => total + burn.amount, 0n),
    },
    claimableUnclaimed: await readClaimableUnclaimed(
      { client: target.client, node, rollup: range.rollup, nowSeconds },
      stuck.map(burn => burn.blockNumber),
      config.stuckAfterSeconds,
    ).catch(error => {
      target.failures.push(labelFailure(deployment.label, error));
      return undefined;
    }),
    unproven: range.hasCheckpointed
      ? backlog(burns.filter(burn => burn.blockNumber > range.provenEnd).map(burn => burn.ageSeconds))
      : undefined,
    initiated: new Set(burns.map(burn => burn.withdrawalId.toLowerCase())),
  };
}

export interface NodeLabels {
  connected?: ReadonlySet<string>;
  failed: ReadonlySet<string>;
}

export function countUnmatched<T extends ClaimedWithdrawal>(
  manifest: DeploymentManifest,
  claimed: T[],
  l2: { nodes: NodeLabels; withdrawals: UnclaimedWithdrawalsByLabel },
): { counts: Map<string, number>; deferred: T[] } {
  const labels = new Map(manifest.deployments.map(deployment => [getAddress(deployment.portal), deployment.label]));
  const counts = new Map([...l2.withdrawals.keys()].map(label => [label, 0]));
  const skipped = new Set<string>();
  const deferred: T[] = [];
  for (const claim of claimed) {
    const label = labels.get(claim.portal) ?? '';
    const initiated = l2.withdrawals.get(label)?.initiated;
    const node = nodeState(l2.nodes, label);
    if (node === 'absent') {
      skipped.add(label);
    } else if (node === 'failed' || initiated === undefined) {
      deferred.push(claim);
    } else if (!initiated.has(claim.id.toLowerCase())) {
      counts.set(label, counts.get(label)! + 1);
    }
  }
  skipped.forEach(label =>
    log.info(`label ${label} has no Aztec node URL parameter; the unmatched withdrawal count skips its claims`),
  );
  return { counts, deferred };
}

function nodeState(nodes: NodeLabels, label: string): 'connected' | 'failed' | 'absent' {
  if (nodes.connected === undefined || nodes.failed.has(label)) {
    return 'failed';
  }
  return nodes.connected.has(label) ? 'connected' : 'absent';
}

export function deferClaims(claims: DeferredClaim[]): DeferredClaim[] {
  const retried = claims.map(claim => ({ ...claim, attempts: claim.attempts + 1 }));
  const kept = retried.filter(claim => claim.attempts <= MAX_CLAIM_ATTEMPTS).slice(-MAX_DEFERRED_CLAIMS);
  retried.forEach(claim =>
    log.warn(
      kept.includes(claim)
        ? `the Aztec node or the withdrawal check of portal ${claim.portal} failed; the unmatched withdrawal count checks claim ${claim.id} again on the next run`
        : `the unmatched withdrawal count drops claim ${claim.id} of portal ${claim.portal}; it keeps at most ${MAX_DEFERRED_CLAIMS} claims for ${MAX_CLAIM_ATTEMPTS} failed checks`,
    ),
  );
  return kept;
}

function backlog(ages: number[]): WithdrawalBacklog {
  return { count: ages.length, oldestAgeSeconds: ages.reduce((oldest, age) => Math.max(oldest, age), 0) };
}

function messageContext(deployment: Deployment): MessageContext {
  return {
    l2Token: AztecAddress.fromStringUnsafe(deployment.l2Token),
    portal: EthAddress.fromString(deployment.portal),
    rollupVersion: BigInt(deployment.rollupVersion),
    chainId: BigInt(deployment.chainId),
  };
}

async function readScanRange(target: EntryTarget) {
  const { client, node, deployment } = target;
  const [proven, checkpointed, portal] = await Promise.all([
    readBlock(node, 'proven'),
    readBlock(node, 'checkpointed').catch(error => {
      target.failures.push(labelFailure(deployment.label, error));
      return undefined;
    }),
    multicallInChunks<unknown>(
      client,
      (['$frozen', '$freezeCheckpointNumber', 'ROLLUP'] as const).map(functionName => ({
        address: deployment.portal,
        abi: OxidePortalAbi,
        functionName,
      })),
    ),
  ]);
  const [frozen, freezeCheckpoint, rollup] = portal.map(resultOf) as [boolean, bigint, Address];
  const cap = frozen ? await readFreezeLastBlock(target, freezeCheckpoint) : Infinity;
  const provenEnd = Math.min(proven.blockNumber, cap);
  const scanEnd = checkpointed ? Math.max(Math.min(checkpointed.blockNumber, cap), provenEnd) : provenEnd;
  return { provenEnd, scanEnd, hasCheckpointed: checkpointed !== undefined, rollup };
}

async function readFreezeLastBlock(target: EntryTarget, checkpoint: bigint): Promise<number> {
  const data = await target.node.getCheckpoint(CheckpointNumber(Number(checkpoint)));
  if (data === undefined) {
    throw new Error(`the node has no checkpoint ${checkpoint}`);
  }
  const lastBlock = data.startBlock + data.blockCount - 1;
  log.info(
    `portal ${target.deployment.portal} of ${target.deployment.label} is frozen at checkpoint ${checkpoint}; the withdrawal check scans up to block ${lastBlock}`,
  );
  return lastBlock;
}

async function readBurnLogs(
  node: ObserverNode,
  l2Token: AztecAddress,
  range: { fromBlock: number; toBlock: number },
): Promise<LogResult[]> {
  const siloedTag = new SiloedTag(await computeSiloedWithdrawalTag(l2Token));
  const [logs] = await queryAllPrivateLogsByTags(node, {
    tags: [siloedTag],
    fromBlock: BlockNumber(range.fromBlock),
    toBlock: BlockNumber(range.toBlock),
  });
  return logs;
}

function toBurn(entry: LogResult, context: MessageContext, nowSeconds: number): Burn {
  const withdrawal = decodePublishedWithdrawal(entry.logData);
  const messageHash = computeWithdrawalMessageHash({ withdrawal, ...context });
  return {
    withdrawalId: computeWithdrawalId(entry.txHash, messageHash).toString() as Hex,
    amount: withdrawal.amount,
    blockNumber: entry.blockNumber,
    ageSeconds: Math.max(nowSeconds - Number(entry.blockTimestamp), 0),
  };
}

async function readSpent(client: PublicClient, deployment: Deployment, burns: Burn[]): Promise<boolean[]> {
  const reads = await multicallInChunks<boolean>(
    client,
    burns.map(burn => ({
      address: deployment.portal,
      abi: OxidePortalAbi,
      functionName: '$isWithdrawalSpent',
      args: [burn.withdrawalId],
    })),
  );
  return reads.map(resultOf);
}
