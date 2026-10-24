import { BlockNumber, CheckpointNumber } from '@aztec/foundation/branded-types';
import { createLogger } from '@aztec/foundation/log';

import { OxidePortalAbi } from '@oxide/l1-contracts/abis/OxidePortal.js';

import {
  type AbiFunction,
  type Address,
  type Hex,
  type PublicClient,
  decodeFunctionData,
  toFunctionSelector,
} from 'viem';

import type { NodesByLabel, ObserverNode } from './aztec_node.js';
import { type CheckResult, type Deadline, type LabelFailure, labelFailure } from './checks.js';
import type { Deployment, DeploymentManifest } from './deployment_manifest.js';
import { DEPOSIT_EVENT, MAX_BLOCKS_PER_RUN, WITHDRAWAL_OR_REFUND_EVENT, readFinalizedBlock } from './l1_events.js';
import {
  type MigrationRefundRow,
  type MigrationRefundState,
  type MigrationRefundStore,
  REFUND_FLOWS,
  type RefundFlow,
} from './migration_refund_store.js';

const log = createLogger('oxide:l1-observer:migration-refunds');

const REFUND_NOTES_ABI = OxidePortalAbi.filter(
  (item): item is Extract<(typeof OxidePortalAbi)[number], { name: 'refundFrozenNotes' }> =>
    item.type === 'function' && item.name === 'refundFrozenNotes',
);

const REFUND_NOTES_SELECTOR = toFunctionSelector(REFUND_NOTES_ABI[0] as AbiFunction).slice(2);

export interface MigrationRefundStats {
  label: string;
  portal: Address;
  unprocessedDeposits: number;
  refunded: Record<RefundFlow, number>;
}

interface PortalScan {
  client: PublicClient;
  node: ObserverNode;
  deployment: Deployment;
  finalized: bigint;
  deadline?: Deadline;
}

type PortalLog = Awaited<ReturnType<typeof readPortalLogs>>[number];

type Item = { key: 'unprocessed' | RefundFlow; count: number };

export async function updateMigrationRefunds(args: {
  client: PublicClient;
  manifest: DeploymentManifest;
  nodes: NodesByLabel;
  store: MigrationRefundStore;
  deadline?: Deadline;
}): Promise<CheckResult<MigrationRefundStats[]>> {
  const [state, finalized] = await Promise.all([args.store.load(), readFinalizedBlock(args.client)]);
  const failures: LabelFailure[] = [];
  const scans = args.manifest.deployments.flatMap(deployment => {
    const node = args.nodes.get(deployment.label);
    return node ? [{ client: args.client, node, deployment, finalized, deadline: args.deadline }] : [];
  });
  await Promise.all(
    scans.map(scan =>
      updatePortal(state, scan).catch(error => failures.push(labelFailure(scan.deployment.label, error))),
    ),
  );
  if (args.deadline?.expired) {
    throw new Error('check deadline passed before save');
  }
  await args.store.save(state);
  return { value: summarize(state, args.manifest), failures };
}

async function updatePortal(state: MigrationRefundState, scan: PortalScan): Promise<void> {
  const row = state.portals[scan.deployment.portal] ?? (await openRow(scan));
  if (row !== undefined) {
    state.portals[scan.deployment.portal] = row;
    await scanL1(scan, row);
  }
}

async function openRow(scan: PortalScan): Promise<MigrationRefundRow | undefined> {
  const { client, node, deployment, finalized } = scan;
  const portal = { address: deployment.portal, abi: OxidePortalAbi, blockNumber: finalized } as const;
  const [frozen, checkpoint] = await Promise.all([
    client.readContract({ ...portal, functionName: '$frozen' }),
    client.readContract({ ...portal, functionName: '$freezeCheckpointNumber' }),
  ]);
  if (!frozen) {
    return undefined;
  }
  const [l1ToL2Next, constants] = await Promise.all([readFrozenL1ToL2Next(node, checkpoint), node.getL1Constants()]);
  log.info(`portal ${deployment.portal} of ${deployment.label} is frozen; the migration refund scan starts`);
  return {
    l1ToL2Next: l1ToL2Next.toString(),
    depositsUntil: finalized.toString(),
    l1Cursor: (BigInt(constants.l1StartBlock) - 1n).toString(),
    unprocessed: 0,
    refunded: Object.fromEntries(REFUND_FLOWS.map(flow => [flow, 0])) as Record<RefundFlow, number>,
  };
}

async function readFrozenL1ToL2Next(node: ObserverNode, checkpoint: bigint): Promise<bigint> {
  const data = await node.getCheckpoint(CheckpointNumber(Number(checkpoint)));
  if (data === undefined) {
    throw new Error(`the node has no checkpoint ${checkpoint}`);
  }
  const blockNumber = data.startBlock + data.blockCount - 1;
  const block = await node.getBlockData(BlockNumber(blockNumber));
  if (block === undefined) {
    throw new Error(`the node has no L2 block ${blockNumber}`);
  }
  return BigInt(block.header.state.l1ToL2MessageTree.nextAvailableLeafIndex);
}

async function scanL1(scan: PortalScan, row: MigrationRefundRow): Promise<void> {
  while (BigInt(row.l1Cursor) < scan.finalized && !scan.deadline?.stopScan) {
    const fromBlock = BigInt(row.l1Cursor) + 1n;
    const end = fromBlock + MAX_BLOCKS_PER_RUN - 1n;
    const toBlock = end < scan.finalized ? end : scan.finalized;
    const logs = await readPortalLogs(scan, { fromBlock, toBlock });
    const items = await Promise.all(logs.map(entry => itemOf(scan.client, entry, BigInt(row.l1ToL2Next))));
    for (const { key, count } of items) {
      if (key === 'unprocessed') {
        row.unprocessed += count;
      } else {
        row.refunded[key] += count;
      }
    }
    row.l1Cursor = toBlock.toString();
  }
}

function readPortalLogs(scan: PortalScan, range: { fromBlock: bigint; toBlock: bigint }) {
  return scan.client.getLogs({
    address: scan.deployment.portal,
    events: [DEPOSIT_EVENT, WITHDRAWAL_OR_REFUND_EVENT],
    ...range,
    strict: true,
  });
}

async function itemOf(client: PublicClient, entry: PortalLog, l1ToL2Next: bigint): Promise<Item> {
  if (entry.eventName === 'Deposit') {
    return { key: 'unprocessed', count: entry.args.index >= l1ToL2Next ? 1 : 0 };
  }
  const flow = REFUND_FLOWS[entry.args.flow - 1];
  if (flow === undefined) {
    return { key: 'unprocessed', count: 0 };
  }
  return { key: flow, count: flow === 'frozen_notes_refund' ? await refundedNotes(client, entry) : 1 };
}

async function refundedNotes(client: PublicClient, entry: { transactionHash: Hex; args: { nullifier: Hex } }) {
  const { input } = await client.getTransaction({ hash: entry.transactionHash });
  for (let at = input.indexOf(REFUND_NOTES_SELECTOR); at >= 0; at = input.indexOf(REFUND_NOTES_SELECTOR, at + 1)) {
    const nullifiers = at % 2 === 0 ? decodedNullifiers(`0x${input.slice(at)}`) : undefined;
    if (nullifiers?.[0]?.toLowerCase() === entry.args.nullifier.toLowerCase()) {
      return nullifiers.filter(nullifier => BigInt(nullifier) !== 0n).length;
    }
  }
  log.warn(`no refundFrozenNotes call in L1 tx ${entry.transactionHash}; the refund counts as one item`);
  return 1;
}

function decodedNullifiers(data: Hex): readonly Hex[] | undefined {
  try {
    const { args } = decodeFunctionData({ abi: REFUND_NOTES_ABI, data });
    return args[0].nullifiers;
  } catch {
    return undefined;
  }
}

function summarize(state: MigrationRefundState, manifest: DeploymentManifest): MigrationRefundStats[] {
  return manifest.deployments.flatMap(({ portal, label }) => {
    const row = state.portals[portal];
    if (row === undefined || BigInt(row.l1Cursor) < BigInt(row.depositsUntil)) {
      return [];
    }
    return [{ label, portal, unprocessedDeposits: row.unprocessed, refunded: row.refunded }];
  });
}
