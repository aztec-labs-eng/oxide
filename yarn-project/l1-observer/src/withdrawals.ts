import { BlockNumber, CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createLogger } from '@aztec-labs/foundation/log';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { type LogResult, SiloedTag, queryAllPrivateLogsByTags } from '@aztec-labs/stdlib/logs';

import { OxidePortalAbi } from '@oxide/l1-contracts/abis/OxidePortal.js';
import {
  computeSiloedWithdrawalTag,
  computeWithdrawalId,
  computeWithdrawalMessageHash,
  decodePublishedWithdrawal,
} from '@oxide/oxide-lib/published_withdrawal.js';

import type { Address, Hex, PublicClient } from 'viem';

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
  volumeByPortal: Record<Address, bigint>;
  oldestAgeSeconds: number;
}

export type UnclaimedWithdrawalsByLabel = Map<string, UnclaimedWithdrawals>;

interface EntryTarget {
  client: PublicClient;
  node: ObserverNode;
  deployment: Deployment;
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
        merge(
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

function merge(entries: UnclaimedWithdrawals[]): UnclaimedWithdrawals {
  return {
    count: entries.reduce((total, entry) => total + entry.count, 0),
    volumeByPortal: Object.assign({}, ...entries.map(entry => entry.volumeByPortal)) as Record<Address, bigint>,
    oldestAgeSeconds: entries.reduce((oldest, entry) => Math.max(oldest, entry.oldestAgeSeconds), 0),
  };
}

async function readEntry(
  target: EntryTarget,
  config: WithdrawalCheckConfig,
  nowSeconds: number,
): Promise<UnclaimedWithdrawals> {
  const { client, node, deployment } = target;
  const context = messageContext(deployment);
  const scanEnd = await readScanEnd(target);
  const logs = await readBurnLogs(node, context.l2Token, {
    fromBlock: Math.max(scanEnd - config.lookbackBlocks + 1, 1),
    toBlock: scanEnd + 1,
  });
  const burns = logs.map(entry => toBurn(entry, context, nowSeconds));
  const spent = await readSpent(client, deployment, burns);
  const unclaimed = burns.filter((burn, index) => !spent[index] && burn.ageSeconds > config.stuckAfterSeconds);
  return {
    count: unclaimed.length,
    volumeByPortal: { [deployment.portal]: unclaimed.reduce((total, burn) => total + burn.amount, 0n) },
    oldestAgeSeconds: unclaimed.reduce((oldest, burn) => Math.max(oldest, burn.ageSeconds), 0),
  };
}

function messageContext(deployment: Deployment): MessageContext {
  return {
    l2Token: AztecAddress.fromStringUnsafe(deployment.l2Token),
    portal: EthAddress.fromString(deployment.portal),
    rollupVersion: BigInt(deployment.rollupVersion),
    chainId: BigInt(deployment.chainId),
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
    ageSeconds: Math.max(nowSeconds - Number(entry.blockTimestamp), 0),
  };
}

function readFrozen(client: PublicClient, deployment: Deployment): Promise<boolean> {
  return client.readContract({ address: deployment.portal, abi: OxidePortalAbi, functionName: '$frozen' });
}

function readSpent(client: PublicClient, deployment: Deployment, burns: Burn[]): Promise<boolean[]> {
  return Promise.all(
    burns.map(burn =>
      client.readContract({
        address: deployment.portal,
        abi: OxidePortalAbi,
        functionName: '$isWithdrawalSpent',
        args: [burn.withdrawalId],
      }),
    ),
  );
}
