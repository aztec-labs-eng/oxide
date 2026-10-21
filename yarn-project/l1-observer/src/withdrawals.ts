import { BlockNumber, CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import { createLogger } from '@aztec-labs/foundation/log';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { type LogResult, SiloedTag, queryAllPrivateLogsByTags } from '@aztec-labs/stdlib/logs';

import { OxidePortalAbi } from '@oxide/l1-contracts/abis/OxidePortal.js';
import {
  computeSiloedWithdrawalMessageHashesTag,
  decodeWithdrawalMessageHashesLog,
} from '@oxide/oxide-lib/da_extractors.js';
import { computeWithdrawalId } from '@oxide/oxide-lib/hash.js';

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
  unclaimed: WithdrawalBacklog;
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

interface InitiatedWithdrawal {
  withdrawalId: Hex;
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
  const byLabel = new Map<string, Deployment[]>();
  for (const deployment of args.manifest.deployments) {
    if (args.nodes.has(deployment.label)) {
      byLabel.set(deployment.label, [...(byLabel.get(deployment.label) ?? []), deployment]);
    }
  }
  const result = await settleLabels(
    [...byLabel].map(([label, deployments]) => ({
      labels: [label],
      run: async () =>
        combine(
          await Promise.all(
            deployments.map(deployment =>
              readEntry(
                { client: args.client, node: args.nodes.get(label)!, deployment, failures },
                args.config,
                args.nowSeconds,
              ),
            ),
          ),
        ),
    })),
  );
  return { value: result.value, failures: [...result.failures, ...failures] };
}

function combine(entries: UnclaimedWithdrawals[]): UnclaimedWithdrawals {
  const sum = (pick: (entry: UnclaimedWithdrawals) => WithdrawalBacklog): WithdrawalBacklog => ({
    count: entries.reduce((total, entry) => total + pick(entry).count, 0),
    oldestAgeSeconds: entries.reduce((oldest, entry) => Math.max(oldest, pick(entry).oldestAgeSeconds), 0),
  });
  const sumAll = (pick: (entry: UnclaimedWithdrawals) => WithdrawalBacklog | undefined) =>
    entries.some(entry => pick(entry) === undefined) ? undefined : sum(entry => pick(entry)!);
  return {
    unclaimed: sum(entry => entry.unclaimed),
    claimableUnclaimed: sumAll(entry => entry.claimableUnclaimed),
    unproven: sumAll(entry => entry.unproven),
    initiated: new Set(entries.flatMap(entry => [...entry.initiated])),
  };
}

async function readEntry(
  target: EntryTarget,
  config: WithdrawalCheckConfig,
  nowSeconds: number,
): Promise<UnclaimedWithdrawals> {
  const { node, deployment } = target;
  const range = await readScanRange(target);
  const logs = await readInitiationLogs(node, AztecAddress.fromStringUnsafe(deployment.l2Token), {
    fromBlock: Math.max(range.provenEnd - config.lookbackBlocks + 1, 1),
    toBlock: range.scanEnd + 1,
  });
  const initiated = logs.flatMap(entry => toInitiatedWithdrawals(entry, nowSeconds));
  const proven = initiated.filter(withdrawal => withdrawal.blockNumber <= range.provenEnd);
  const spent = await readSpent(target.client, deployment, proven);
  const stuck = proven.filter((withdrawal, index) => !spent[index] && withdrawal.ageSeconds > config.stuckAfterSeconds);
  return {
    unclaimed: backlog(stuck.map(withdrawal => withdrawal.ageSeconds)),
    claimableUnclaimed: await readClaimableUnclaimed(
      { client: target.client, node, rollup: range.rollup, nowSeconds },
      stuck.map(withdrawal => withdrawal.blockNumber),
      config.stuckAfterSeconds,
    ).catch(error => {
      target.failures.push(labelFailure(deployment.label, error));
      return undefined;
    }),
    unproven: range.hasCheckpointed
      ? backlog(
          initiated
            .filter(withdrawal => withdrawal.blockNumber > range.provenEnd)
            .map(withdrawal => withdrawal.ageSeconds),
        )
      : undefined,
    initiated: new Set(initiated.map(withdrawal => withdrawal.withdrawalId.toLowerCase())),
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

async function readInitiationLogs(
  node: ObserverNode,
  l2Token: AztecAddress,
  range: { fromBlock: number; toBlock: number },
): Promise<LogResult[]> {
  const siloedTag = new SiloedTag(await computeSiloedWithdrawalMessageHashesTag(l2Token));
  const [logs] = await queryAllPrivateLogsByTags(node, {
    tags: [siloedTag],
    fromBlock: BlockNumber(range.fromBlock),
    toBlock: BlockNumber(range.toBlock),
  });
  return logs;
}

function toInitiatedWithdrawals(entry: LogResult, nowSeconds: number): InitiatedWithdrawal[] {
  const ageSeconds = Math.max(nowSeconds - Number(entry.blockTimestamp), 0);
  return decodeWithdrawalMessageHashesLog(entry.logData).map(messageHash => ({
    withdrawalId: computeWithdrawalId(entry.txHash, messageHash).toString() as Hex,
    blockNumber: entry.blockNumber,
    ageSeconds,
  }));
}

async function readSpent(
  client: PublicClient,
  deployment: Deployment,
  withdrawals: InitiatedWithdrawal[],
): Promise<boolean[]> {
  const reads = await multicallInChunks<boolean>(
    client,
    withdrawals.map(withdrawal => ({
      address: deployment.portal,
      abi: OxidePortalAbi,
      functionName: '$isWithdrawalSpent',
      args: [withdrawal.withdrawalId],
    })),
  );
  return reads.map(resultOf);
}
