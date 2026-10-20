import { BlockNumber } from '@aztec-labs/foundation/branded-types';
import type { L1RollupConstants } from '@aztec-labs/stdlib/epoch-helpers';

import { type Address, type PublicClient, parseAbiItem } from 'viem';

import type { ObserverNode } from './aztec_node.js';

const L2_PROOF_VERIFIED = parseAbiItem(
  'event L2ProofVerified(uint256 indexed checkpointNumber, address indexed proverId)',
);

export interface ProofContext {
  client: PublicClient;
  node: ObserverNode;
  rollup: Address;
  nowSeconds: number;
}

interface WindowedContext extends ProofContext {
  windowBlocks: bigint;
}

export async function readClaimableUnclaimed(
  context: ProofContext,
  blockNumbers: number[],
  stuckAfterSeconds: number,
): Promise<{ count: number; oldestAgeSeconds: number }> {
  const blocks = [...new Set(blockNumbers)].sort((a, b) => a - b);
  if (blocks.length === 0) {
    return { count: 0, oldestAgeSeconds: 0 };
  }
  const windowBlocks = proofWindowL1Blocks(await context.node.getL1Constants());
  const ageOf = memoize((block: number) => readProofAge({ ...context, windowBlocks }, block));
  const stuckBlocks = await countLeading(blocks, async block => (await ageOf(block)) > stuckAfterSeconds);
  if (stuckBlocks === 0) {
    return { count: 0, oldestAgeSeconds: 0 };
  }
  const lastStuck = blocks[stuckBlocks - 1];
  return {
    count: blockNumbers.filter(block => block <= lastStuck).length,
    oldestAgeSeconds: await ageOf(blocks[0]),
  };
}

function proofWindowL1Blocks(constants: L1RollupConstants): bigint {
  const seconds = (1 + constants.proofSubmissionEpochs) * constants.epochDuration * constants.slotDuration;
  return BigInt(Math.ceil(seconds / constants.ethereumSlotDuration));
}

async function countLeading<T>(items: T[], holds: (item: T) => Promise<boolean>): Promise<number> {
  let low = 0;
  let high = items.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (await holds(items[middle])) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low;
}

function memoize<T>(read: (key: number) => Promise<T>): (key: number) => Promise<T> {
  const cache = new Map<number, Promise<T>>();
  return key => {
    if (!cache.has(key)) {
      cache.set(key, read(key));
    }
    return cache.get(key)!;
  };
}

async function readProofAge(context: WindowedContext, blockNumber: number): Promise<number> {
  const block = await context.node.getBlockData(BlockNumber(blockNumber));
  if (block === undefined) {
    throw new Error(`the node has no L2 block ${blockNumber}`);
  }
  const checkpoint = await context.node.getCheckpoint(block.checkpointNumber, { includeL1PublishInfo: true });
  if (checkpoint === undefined || !checkpoint.l1.published) {
    throw new Error(`the node has no L1 publication of checkpoint ${block.checkpointNumber}`);
  }
  const provenAt = await readProvenAt(context, BigInt(block.checkpointNumber), checkpoint.l1.blockNumber);
  return Math.max(context.nowSeconds - Number(provenAt), 0);
}

async function readProvenAt(context: WindowedContext, checkpoint: bigint, publishedAt: bigint): Promise<bigint> {
  const head = await context.client.getBlockNumber();
  const end = publishedAt + context.windowBlocks;
  const toBlock = end < head ? end : head;
  const logs = await context.client.getLogs({
    address: context.rollup,
    event: L2_PROOF_VERIFIED,
    fromBlock: publishedAt,
    toBlock,
  });
  const proof = logs.find(entry => entry.args.checkpointNumber! >= checkpoint);
  if (proof === undefined) {
    throw new Error(`no proof covers checkpoint ${checkpoint} in L1 blocks ${publishedAt} to ${toBlock}`);
  }
  const { timestamp } = await context.client.getBlock({ blockNumber: proof.blockNumber });
  return timestamp;
}
