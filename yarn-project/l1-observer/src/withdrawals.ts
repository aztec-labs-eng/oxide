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

import type { Address, Hex, PublicClient } from 'viem';

import { type NodesByLabel, type ObserverNode, readBlock } from './aztec_node.js';
import { readClaimableUnclaimed } from './checkpoint_proofs.js';
import { type CheckResult, settleLabels } from './checks.js';
import type { Deployment, DeploymentManifest } from './deployment_manifest.js';
import { multicallInChunks, resultOf } from './multicall.js';

const log = createLogger('oxide:l1-observer:withdrawals');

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
  claimableUnclaimed: WithdrawalBacklog;
  unproven: WithdrawalBacklog;
}

export type UnclaimedWithdrawalsByLabel = Map<string, UnclaimedWithdrawals>;

interface EntryTarget {
  client: PublicClient;
  node: ObserverNode;
  deployment: Deployment;
}

interface ScanRange {
  provenEnd: number;
  scanEnd: number;
  rollup: Address;
}

interface InitiatedWithdrawal {
  withdrawalId: Hex;
  blockNumber: number;
  ageSeconds: number;
}

export function readUnclaimedWithdrawals(args: {
  client: PublicClient;
  manifest: DeploymentManifest;
  nodes: NodesByLabel;
  config: WithdrawalCheckConfig;
  nowSeconds: number;
}): Promise<CheckResult<UnclaimedWithdrawalsByLabel>> {
  const byLabel = new Map<string, Deployment[]>();
  for (const deployment of args.manifest.deployments) {
    if (args.nodes.has(deployment.label)) {
      byLabel.set(deployment.label, [...(byLabel.get(deployment.label) ?? []), deployment]);
    }
  }
  return settleLabels(
    [...byLabel].map(([label, deployments]) => ({
      labels: [label],
      run: async () =>
        combine(
          await Promise.all(
            deployments.map(deployment =>
              readEntry(
                { client: args.client, node: args.nodes.get(label)!, deployment },
                args.config,
                args.nowSeconds,
              ),
            ),
          ),
        ),
    })),
  );
}

function combine(entries: UnclaimedWithdrawals[]): UnclaimedWithdrawals {
  const sum = (pick: (entry: UnclaimedWithdrawals) => WithdrawalBacklog): WithdrawalBacklog => ({
    count: entries.reduce((total, entry) => total + pick(entry).count, 0),
    oldestAgeSeconds: entries.reduce((oldest, entry) => Math.max(oldest, pick(entry).oldestAgeSeconds), 0),
  });
  return {
    unclaimed: sum(entry => entry.unclaimed),
    claimableUnclaimed: sum(entry => entry.claimableUnclaimed),
    unproven: sum(entry => entry.unproven),
  };
}

async function readEntry(
  target: EntryTarget,
  config: WithdrawalCheckConfig,
  nowSeconds: number,
): Promise<UnclaimedWithdrawals> {
  const { client, node, deployment } = target;
  const range = await readScanRange(target);
  const logs = await readInitiationLogs(node, AztecAddress.fromStringUnsafe(deployment.l2Token), {
    fromBlock: Math.max(range.provenEnd - config.lookbackBlocks + 1, 1),
    toBlock: range.scanEnd + 1,
  });
  const initiated = logs.flatMap(entry => toInitiatedWithdrawals(entry, nowSeconds));
  const proven = initiated.filter(withdrawal => withdrawal.blockNumber <= range.provenEnd);
  const spent = await readSpent(client, deployment, proven);
  const unspent = proven.filter((_, index) => !spent[index]);
  return {
    unclaimed: backlog(unspent.map(withdrawal => withdrawal.ageSeconds).filter(age => age > config.stuckAfterSeconds)),
    claimableUnclaimed: await readClaimableUnclaimed(
      { client, node, rollup: range.rollup, nowSeconds },
      unspent.map(withdrawal => withdrawal.blockNumber),
      config.stuckAfterSeconds,
    ),
    unproven: backlog(
      initiated.filter(withdrawal => withdrawal.blockNumber > range.provenEnd).map(withdrawal => withdrawal.ageSeconds),
    ),
  };
}

function backlog(ages: number[]): WithdrawalBacklog {
  return { count: ages.length, oldestAgeSeconds: ages.reduce((oldest, age) => Math.max(oldest, age), 0) };
}

async function readScanRange(target: EntryTarget): Promise<ScanRange> {
  const { client, node, deployment } = target;
  const [proven, checkpointed, portal] = await Promise.all([
    readBlock(node, 'proven'),
    readBlock(node, 'checkpointed'),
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
  return {
    provenEnd: Math.min(proven.blockNumber, cap),
    scanEnd: Math.min(checkpointed.blockNumber, cap),
    rollup,
  };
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
