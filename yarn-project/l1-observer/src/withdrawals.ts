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

import type { Address, Hex, PublicClient } from 'viem';

import { type NodesByLabel, type ObserverNode, readBlock } from './aztec_node.js';
import { readClaimableUnclaimed } from './checkpoint_proofs.js';
import { type CheckResult, type LabelFailure, labelFailure, settleLabels } from './checks.js';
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
  unclaimed: WithdrawalBacklog & { volume: bigint };
  claimableUnclaimed?: WithdrawalBacklog;
  unproven?: WithdrawalBacklog;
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
  };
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
