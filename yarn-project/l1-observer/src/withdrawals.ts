import { BlockNumber, CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import { createLogger } from '@aztec-labs/foundation/log';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { type LogResult, SiloedTag, queryAllPrivateLogsByTags } from '@aztec-labs/stdlib/logs';

import { OxidePortalAbi } from '@oxide/l1-contracts/abis/OxidePortal.js';
import { computeWithdrawalId } from '@oxide/oxide-lib/withdrawal_hash.js';
import {
  computeSiloedWithdrawalMessageHashesTag,
  decodeWithdrawalMessageHashesLog,
} from '@oxide/oxide-lib/withdrawal_message_hashes_log.js';

import type { Hex, PublicClient } from 'viem';

import { type NodesByLabel, type ObserverNode, readBlock } from './aztec_node.js';
import { type CheckResult, settleLabels } from './checks.js';
import type { Deployment, DeploymentManifest } from './deployment_manifest.js';

const log = createLogger('oxide:l1-observer:withdrawals');

export interface WithdrawalCheckConfig {
  lookbackBlocks: number;
  stuckAfterSeconds: number;
}

export interface UnclaimedWithdrawals {
  count: number;
  oldestAgeSeconds: number;
}

export type UnclaimedWithdrawalsByLabel = Map<string, UnclaimedWithdrawals>;

interface EntryTarget {
  client: PublicClient;
  node: ObserverNode;
  deployment: Deployment;
}

interface InitiatedWithdrawal {
  withdrawalId: Hex;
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
  return {
    count: entries.reduce((total, entry) => total + entry.count, 0),
    oldestAgeSeconds: entries.reduce((oldest, entry) => Math.max(oldest, entry.oldestAgeSeconds), 0),
  };
}

async function readEntry(
  target: EntryTarget,
  config: WithdrawalCheckConfig,
  nowSeconds: number,
): Promise<UnclaimedWithdrawals> {
  const { client, node, deployment } = target;
  const scanEnd = await readScanEnd(target);
  const logs = await readInitiationLogs(node, AztecAddress.fromStringUnsafe(deployment.l2Token), {
    fromBlock: Math.max(scanEnd - config.lookbackBlocks + 1, 1),
    toBlock: scanEnd + 1,
  });
  const initiated = logs.flatMap(entry => toInitiatedWithdrawals(entry, nowSeconds));
  const spent = await readSpent(client, deployment, initiated);
  const unclaimed = initiated.filter(
    (withdrawal, index) => !spent[index] && withdrawal.ageSeconds > config.stuckAfterSeconds,
  );
  return {
    count: unclaimed.length,
    oldestAgeSeconds: unclaimed.reduce((oldest, withdrawal) => Math.max(oldest, withdrawal.ageSeconds), 0),
  };
}

async function readScanEnd(target: EntryTarget): Promise<number> {
  const { client, node, deployment } = target;
  const [proven, frozen] = await Promise.all([readBlock(node, 'proven'), readFrozen(client, deployment)]);
  if (!frozen) {
    return proven.blockNumber;
  }
  const checkpoint = await client.readContract({
    address: deployment.portal,
    abi: OxidePortalAbi,
    functionName: '$freezeCheckpointNumber',
  });
  const data = await node.getCheckpoint(CheckpointNumber(Number(checkpoint)));
  if (data === undefined) {
    throw new Error(`the node has no checkpoint ${checkpoint}`);
  }
  const lastBlock = data.startBlock + data.blockCount - 1;
  log.info(
    `portal ${deployment.portal} of ${deployment.label} is frozen at checkpoint ${checkpoint}; the withdrawal check scans up to block ${lastBlock}`,
  );
  return Math.min(proven.blockNumber, lastBlock);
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
    ageSeconds,
  }));
}

function readFrozen(client: PublicClient, deployment: Deployment): Promise<boolean> {
  return client.readContract({ address: deployment.portal, abi: OxidePortalAbi, functionName: '$frozen' });
}

function readSpent(
  client: PublicClient,
  deployment: Deployment,
  withdrawals: InitiatedWithdrawal[],
): Promise<boolean[]> {
  return Promise.all(
    withdrawals.map(withdrawal =>
      client.readContract({
        address: deployment.portal,
        abi: OxidePortalAbi,
        functionName: '$isWithdrawalSpent',
        args: [withdrawal.withdrawalId],
      }),
    ),
  );
}
