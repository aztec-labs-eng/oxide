import { BlockNumber } from '@aztec/foundation/branded-types';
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

import type { Hex, PublicClient } from 'viem';

import type { NodesByLabel, ObserverNode } from './aztec_node.js';
import { type CheckResult, type LabelFailure, labelFailure } from './checks.js';
import type { Deployment, DeploymentManifest } from './deployment_manifest.js';

const log = createLogger('oxide:l1-observer:withdrawals');

export interface WithdrawalCheckConfig {
  lookbackBlocks: number;
  stuckAfterSeconds: number;
}

export interface UnclaimedWithdrawals {
  count: number;
  volume: bigint;
  oldestAgeSeconds: number;
}

export type UnclaimedWithdrawalsByLabel = Map<string, UnclaimedWithdrawals>;

interface Burn {
  withdrawalId: Hex;
  amount: bigint;
  ageSeconds: number;
}

export async function readUnclaimedWithdrawals(args: {
  client: PublicClient;
  manifest: DeploymentManifest;
  nodes: NodesByLabel;
  config: WithdrawalCheckConfig;
  nowSeconds: number;
}): Promise<CheckResult<UnclaimedWithdrawalsByLabel>> {
  const deployments = args.manifest.deployments.filter(deployment => args.nodes.has(deployment.label));
  const settled = await Promise.allSettled(
    deployments.map(deployment =>
      readEntry(
        { client: args.client, node: args.nodes.get(deployment.label)!, deployment },
        args.config,
        args.nowSeconds,
      ),
    ),
  );
  const value: UnclaimedWithdrawalsByLabel = new Map();
  const failures: LabelFailure[] = [];
  settled.forEach((result, index) => {
    const { label } = deployments[index];
    if (result.status === 'rejected') {
      failures.push(labelFailure(label, result.reason));
    } else if (result.value !== undefined) {
      value.set(label, result.value);
    }
  });
  return { value, failures };
}

async function readEntry(
  target: { client: PublicClient; node: ObserverNode; deployment: Deployment },
  config: WithdrawalCheckConfig,
  nowSeconds: number,
): Promise<UnclaimedWithdrawals | undefined> {
  const { client, node, deployment } = target;
  if (await readFrozen(client, deployment)) {
    log.info(`portal ${deployment.portal} of ${deployment.label} is frozen; the withdrawal check skips it`);
    return undefined;
  }
  const logs = await readBurnLogs(node, deployment, config.lookbackBlocks);
  const burns = logs.map(entry => toBurn(entry, deployment, nowSeconds));
  const spent = await readSpent(client, deployment, burns);
  const unclaimed = burns.filter((burn, index) => !spent[index] && burn.ageSeconds > config.stuckAfterSeconds);
  return {
    count: unclaimed.length,
    volume: unclaimed.reduce((total, burn) => total + burn.amount, 0n),
    oldestAgeSeconds: unclaimed.reduce((oldest, burn) => Math.max(oldest, burn.ageSeconds), 0),
  };
}

async function readBurnLogs(node: ObserverNode, deployment: Deployment, lookbackBlocks: number): Promise<LogResult[]> {
  const proven = await node.getBlockData('proven');
  if (proven === undefined) {
    throw new Error('the node has no proven L2 block');
  }
  const provenTip = proven.header.globalVariables.blockNumber;
  const siloedTag = new SiloedTag(await computeSiloedWithdrawalTag(AztecAddress.fromStringUnsafe(deployment.l2Token)));
  const [logs] = await queryAllPrivateLogsByTags(node, {
    tags: [siloedTag],
    fromBlock: BlockNumber(Math.max(provenTip - lookbackBlocks + 1, 1)),
    toBlock: BlockNumber(provenTip + 1),
  });
  return logs;
}

function toBurn(entry: LogResult, deployment: Deployment, nowSeconds: number): Burn {
  const withdrawal = decodePublishedWithdrawal(entry.logData);
  const messageHash = computeWithdrawalMessageHash({
    withdrawal,
    l2Token: AztecAddress.fromStringUnsafe(deployment.l2Token),
    portal: EthAddress.fromString(deployment.portal),
    rollupVersion: BigInt(deployment.rollupVersion),
    chainId: BigInt(deployment.chainId),
  });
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
