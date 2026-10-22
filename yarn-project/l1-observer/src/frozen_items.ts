import { BlockNumber, CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { createLogger } from '@aztec-labs/foundation/log';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { computeNoteHashNonce, computeUniqueNoteHash } from '@aztec-labs/stdlib/hash';
import { MAX_LOGS_PER_TAG } from '@aztec-labs/stdlib/interfaces/client';
import { LogCursor, type LogResult, SiloedTag } from '@aztec-labs/stdlib/logs';

import { OxidePortalAbi } from '@oxide/l1-contracts/abis/OxidePortal.js';
import { DA_PAYLOAD_OFFSET, computeSiloedDaTag } from '@oxide/oxide-lib/da_extractors.js';
import { TEE_NOTES_DA_TAG, TEE_REQUIRED_NULLIFIERS_DA_TAG } from '@oxide/oxide-lib/oxide_constants.gen.js';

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
import {
  type FrozenItemState,
  type FrozenItemStore,
  type FrozenPortalRow,
  REFUND_FLOWS,
  type RefundFlow,
  type TagScan,
} from './frozen_item_store.js';
import { DEPOSIT_EVENT, MAX_BLOCKS_PER_RUN, WITHDRAWAL_OR_REFUND_EVENT } from './l1_events.js';

const log = createLogger('oxide:l1-observer:frozen-items');

const REFUND_NOTES_ABI = OxidePortalAbi.filter(
  (item): item is Extract<(typeof OxidePortalAbi)[number], { name: 'refundFrozenNotes' }> =>
    item.type === 'function' && item.name === 'refundFrozenNotes',
);

const REFUND_NOTES_SELECTOR = toFunctionSelector(REFUND_NOTES_ABI[0] as AbiFunction).slice(2);

export interface FrozenItemStats {
  label: string;
  portal: Address;
  frozenItems: number;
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

type Item = { key: 'processed' | 'unprocessed' | RefundFlow; count: number };

const TAG_SCANS = [
  { daTag: TEE_NOTES_DA_TAG, key: 'teeNotes', matched: teeNotesOf },
  { daTag: TEE_REQUIRED_NULLIFIERS_DA_TAG, key: 'requiredNullifiers', matched: requiredNullifiersOf },
] as const;

export async function updateFrozenItems(args: {
  client: PublicClient;
  manifest: DeploymentManifest;
  nodes: NodesByLabel;
  store: FrozenItemStore;
  deadline?: Deadline;
}): Promise<CheckResult<FrozenItemStats[]>> {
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

async function updatePortal(state: FrozenItemState, scan: PortalScan): Promise<void> {
  const row = state.portals[scan.deployment.portal] ?? (await openRow(scan));
  if (row === undefined) {
    return;
  }
  state.portals[scan.deployment.portal] = row;
  await scanTags(scan, row);
  await scanL1(scan, row);
}

async function openRow(scan: PortalScan): Promise<FrozenPortalRow | undefined> {
  const { client, node, deployment, finalized } = scan;
  const portal = { address: deployment.portal, abi: OxidePortalAbi, blockNumber: finalized } as const;
  const [frozen, checkpoint] = await Promise.all([
    client.readContract({ ...portal, functionName: '$frozen' }),
    client.readContract({ ...portal, functionName: '$freezeCheckpointNumber' }),
  ]);
  if (!frozen) {
    return undefined;
  }
  const [tip, constants] = await Promise.all([readFrozenTip(node, checkpoint), node.getL1Constants()]);
  log.info(`portal ${deployment.portal} of ${deployment.label} is frozen; the frozen item scan starts`);
  return {
    frozenTipBlock: tip.blockNumber,
    l1ToL2Next: tip.l1ToL2Next.toString(),
    depositsUntil: finalized.toString(),
    l1Cursor: (BigInt(constants.l1StartBlock) - 1n).toString(),
    processed: 0,
    unprocessed: 0,
    refunded: Object.fromEntries(REFUND_FLOWS.map(flow => [flow, 0])) as Record<RefundFlow, number>,
    teeNotes: { count: 0, done: false },
    requiredNullifiers: { count: 0, done: false },
  };
}

async function readFrozenTip(node: ObserverNode, checkpoint: bigint) {
  const data = await node.getCheckpoint(CheckpointNumber(Number(checkpoint)));
  if (data === undefined) {
    throw new Error(`the node has no checkpoint ${checkpoint}`);
  }
  const blockNumber = data.startBlock + data.blockCount - 1;
  const block = await node.getBlockData(BlockNumber(blockNumber));
  if (block === undefined) {
    throw new Error(`the node has no L2 block ${blockNumber}`);
  }
  return { blockNumber, l1ToL2Next: BigInt(block.header.state.l1ToL2MessageTree.nextAvailableLeafIndex) };
}

async function scanTags(scan: PortalScan, row: FrozenPortalRow): Promise<void> {
  const l2Token = AztecAddress.fromStringUnsafe(scan.deployment.l2Token);
  const tags = await Promise.all(
    TAG_SCANS.map(async ({ daTag, key, matched }) => ({
      tagScan: row[key],
      matched,
      tag: new SiloedTag(await computeSiloedDaTag(l2Token, daTag)),
    })),
  );
  let open = tags.filter(t => !t.tagScan.done);
  while (open.length > 0 && !scan.deadline?.stopScan) {
    const pages = await scan.node.getPrivateLogsByTags({
      tags: open.map(({ tag, tagScan }) => ({ tag, afterLog: LogCursor.parseOptional(tagScan.after ?? '') })),
      toBlock: BlockNumber(row.frozenTipBlock + 1),
      includeEffects: true,
    });
    await Promise.all(open.map((t, index) => addPage(t.tagScan, pages[index], t.matched)));
    open = open.filter(t => !t.tagScan.done);
  }
}

async function addPage(tagScan: TagScan, page: LogResult[], matched: (entry: LogResult) => Fr[] | Promise<Fr[]>) {
  const values = await Promise.all(page.map(async entry => await matched(entry)));
  page.forEach((entry, index) => {
    const hash = entry.txHash.toString();
    const seen = tagScan.tx?.hash === hash ? tagScan.tx.values : [];
    const fresh = [...new Set(values[index].map(String))].filter(value => !seen.includes(value));
    tagScan.count += fresh.length;
    tagScan.tx = { hash, values: [...seen, ...fresh] };
  });
  tagScan.after = page.length > 0 ? LogCursor.fromLog(page[page.length - 1]).toString() : tagScan.after;
  tagScan.done = page.length < MAX_LOGS_PER_TAG;
}

async function teeNotesOf(entry: LogResult): Promise<Fr[]> {
  const { noteHashes, nullifiers } = effectsOf(entry);
  const nonces = await Promise.all(noteHashes.map((_, index) => computeNoteHashNonce(nullifiers[0], index)));
  const matches = await Promise.all(
    payloadOf(entry).map(async teeNote => {
      const unique = await Promise.all(nonces.map(nonce => computeUniqueNoteHash(nonce, teeNote)));
      return noteHashes.filter((hash, index) => hash.equals(unique[index]));
    }),
  );
  return matches.flat();
}

function requiredNullifiersOf(entry: LogResult): Fr[] {
  const nullifiers = effectsOf(entry).nullifiers.slice(1);
  return payloadOf(entry).filter(required => nullifiers.some(nullifier => nullifier.equals(required)));
}

function effectsOf(entry: LogResult) {
  const { noteHashes, nullifiers } = entry;
  if (noteHashes === undefined || nullifiers === undefined) {
    throw new Error(`the node returned no effects for tx ${entry.txHash}`);
  }
  return { noteHashes, nullifiers };
}

function payloadOf(entry: LogResult) {
  return entry.logData.slice(DA_PAYLOAD_OFFSET);
}

async function scanL1(scan: PortalScan, row: FrozenPortalRow): Promise<void> {
  while (BigInt(row.l1Cursor) < scan.finalized && !scan.deadline?.stopScan) {
    const fromBlock = BigInt(row.l1Cursor) + 1n;
    const end = fromBlock + MAX_BLOCKS_PER_RUN - 1n;
    const toBlock = end < scan.finalized ? end : scan.finalized;
    const logs = await readPortalLogs(scan, { fromBlock, toBlock });
    const items = await Promise.all(logs.map(entry => itemOf(scan.client, entry, BigInt(row.l1ToL2Next))));
    for (const item of items) {
      if (item?.key === 'processed' || item?.key === 'unprocessed') {
        row[item.key] += item.count;
      } else if (item !== undefined) {
        row.refunded[item.key] += item.count;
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

async function itemOf(client: PublicClient, entry: PortalLog, l1ToL2Next: bigint): Promise<Item | undefined> {
  if (entry.eventName === 'Deposit') {
    return { key: entry.args.index < l1ToL2Next ? 'processed' : 'unprocessed', count: 1 };
  }
  const flow = REFUND_FLOWS[entry.args.flow - 1];
  if (flow === undefined) {
    return undefined;
  }
  return { key: flow, count: flow === 'frozen_notes_refund' ? await refundedNotes(client, entry) : 1 };
}

async function refundedNotes(client: PublicClient, entry: { transactionHash: Hex; args: { nullifier: Hex } }) {
  const { input } = await client.getTransaction({ hash: entry.transactionHash });
  for (let at = input.indexOf(REFUND_NOTES_SELECTOR); at >= 0; at = input.indexOf(REFUND_NOTES_SELECTOR, at + 1)) {
    const nullifiers = at % 2 === 0 ? decodedNullifiers(`0x${input.slice(at)}`) : undefined;
    if (nullifiers?.[0]?.toLowerCase() === entry.args.nullifier.toLowerCase()) {
      return nullifiers.length;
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

function summarize(state: FrozenItemState, manifest: DeploymentManifest): FrozenItemStats[] {
  return manifest.deployments.flatMap(({ portal, label }) => {
    const row = state.portals[portal];
    if (!row?.teeNotes.done || !row.requiredNullifiers.done || BigInt(row.l1Cursor) < BigInt(row.depositsUntil)) {
      return [];
    }
    return [
      {
        label,
        portal,
        frozenItems: row.teeNotes.count + row.processed - row.requiredNullifiers.count,
        unprocessedDeposits: row.unprocessed,
        refunded: row.refunded,
      },
    ];
  });
}

async function readFinalizedBlock(client: PublicClient): Promise<bigint> {
  const block = await client.getBlock({ blockTag: 'finalized' });
  if (block.number === null) {
    throw new Error('finalized L1 block has no number');
  }
  return block.number;
}
