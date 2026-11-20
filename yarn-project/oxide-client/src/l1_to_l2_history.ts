import { Fr } from '@aztec-labs/aztec.js/fields';
import { DomainSeparator, L1_TO_L2_MSG_TREE_HEIGHT } from '@aztec-labs/constants';
import type { Tuple } from '@aztec-labs/foundation/serialize';
import { MembershipWitness } from '@aztec-labs/foundation/trees';
import type { BlockHeader } from '@aztec-labs/stdlib/tx';

import type { OxidePortalContract } from '@oxide/l1-contracts';
import { markConstrained } from '@oxide/oxide-lib/constrained.js';
import { makeHasher, verifyL1ToL2MessageMembership } from '@oxide/oxide-lib/membership.js';

import { type Hex, type PublicClient, parseAbiItem } from 'viem';

import type { ChainDataSource } from './chain_data_source.js';

const merkleHash = makeHasher(DomainSeparator.MERKLE_HASH);

let emptySubtreeHashes: Promise<Fr[]> | undefined;

/** The root of an empty subtree on each level of the L1->L2 message tree. Level 0 is an empty leaf. */
function getEmptySubtreeHashes(): Promise<Fr[]> {
  emptySubtreeHashes ??= (async () => {
    const hashes = [Fr.ZERO];
    for (let level = 1; level <= L1_TO_L2_MSG_TREE_HEIGHT; level++) {
      hashes.push(await merkleHash(hashes[level - 1], hashes[level - 1]));
    }
    return hashes;
  })();
  return emptySubtreeHashes;
}

/**
 * Rebuilds the sibling path that leaf `leafIndex` of the L1->L2 message tree had when the tree held `size` leaves.
 * The inputs are the current sibling paths of that leaf and of leaf `size - 1`, and the value of leaf `size - 1`.
 *
 * The tree is append-only. A sibling to the left of the path, or a sibling whose leaves are all below `size`, has the
 * same value now as at `size`. A sibling whose leaves are all at or above `size` was empty at `size`. The one sibling
 * left on a level holds leaf `size - 1` and leaves that were empty at `size`. Its value at `size` comes from leaf
 * `size - 1` and the left siblings on the path of that leaf.
 */
export async function rebuildL1ToL2SiblingPath(args: {
  leafIndex: bigint;
  currentPath: Fr[];
  size: bigint;
  lastLeaf: Fr;
  lastLeafCurrentPath: Fr[];
}): Promise<Fr[]> {
  const { leafIndex, currentPath, size, lastLeaf, lastLeafCurrentPath } = args;
  if (leafIndex < 0n || leafIndex >= size) {
    throw new Error(`L1->L2 leaf ${leafIndex} is not in a tree of ${size} leaves`);
  }
  if (currentPath.length !== L1_TO_L2_MSG_TREE_HEIGHT || lastLeafCurrentPath.length !== L1_TO_L2_MSG_TREE_HEIGHT) {
    throw new Error(`An L1->L2 sibling path has ${L1_TO_L2_MSG_TREE_HEIGHT} levels`);
  }
  const empty = await getEmptySubtreeHashes();
  const last = size - 1n;

  const lastLeafAncestors = [lastLeaf];
  for (let level = 0; level < L1_TO_L2_MSG_TREE_HEIGHT - 1; level++) {
    const node = lastLeafAncestors[level];
    lastLeafAncestors.push(
      ((last >> BigInt(level)) & 1n) === 1n
        ? await merkleHash(lastLeafCurrentPath[level], node)
        : await merkleHash(node, empty[level]),
    );
  }

  const path: Fr[] = [];
  for (let level = 0; level < L1_TO_L2_MSG_TREE_HEIGHT; level++) {
    const shift = BigInt(level);
    if (((leafIndex >> shift) & 1n) === 1n) {
      path.push(currentPath[level]);
      continue;
    }
    const siblingFirst = ((leafIndex >> shift) + 1n) << shift;
    const siblingLast = siblingFirst + (1n << shift) - 1n;
    if (siblingFirst > last) {
      path.push(empty[level]);
    } else if (siblingLast <= last) {
      path.push(currentPath[level]);
    } else {
      path.push(lastLeafAncestors[level]);
    }
  }
  return path;
}

/** Gives the L1->L2 message at a leaf index of the L1->L2 message tree. */
export interface L1ToL2MessageLog {
  /**
   * Returns the hash of the message at `leafIndex`. The message was sent on L1 at or before `sentBy`, an L1 timestamp
   * in seconds.
   */
  getMessageHash(leafIndex: bigint, sentBy: bigint): Promise<Fr>;
}

/**
 * Returns the membership witness of `messageHash` in the L1->L2 message tree of `referenceBlock`, built from the
 * current tree of `chain`. Use it when `chain` no longer keeps the world state of `referenceBlock`: a node keeps the
 * world state of recent checkpoints only. The witness is verified against the L1->L2 root of `referenceBlock` before
 * it is returned, so a wrong answer from `chain` or `log` gives an error, not a wrong witness.
 */
export async function fetchHistoricalL1ToL2MessageWitness(
  chain: Pick<ChainDataSource, 'getL1ToL2MessageMembershipWitness'>,
  log: L1ToL2MessageLog,
  messageHash: Fr,
  referenceBlock: BlockHeader,
): Promise<MembershipWitness<typeof L1_TO_L2_MSG_TREE_HEIGHT>> {
  const { root, nextAvailableLeafIndex } = referenceBlock.state.l1ToL2MessageTree;
  const size = BigInt(nextAvailableLeafIndex);
  if (size === 0n) {
    throw new Error(`The L1->L2 message tree of the reference block is empty`);
  }
  const lastLeaf = await log.getMessageHash(size - 1n, referenceBlock.globalVariables.timestamp);
  const [current, last] = await Promise.all([
    chain.getL1ToL2MessageMembershipWitness('checkpointed', messageHash),
    chain.getL1ToL2MessageMembershipWitness('checkpointed', lastLeaf),
  ]);
  if (!current) {
    throw new Error(`L1->L2 message ${messageHash} is not in the L1->L2 message tree`);
  }
  if (!last || last[0] !== size - 1n) {
    throw new Error(`L1->L2 message ${lastLeaf} is not at leaf ${size - 1n} of the L1->L2 message tree`);
  }
  const path = await rebuildL1ToL2SiblingPath({
    leafIndex: current[0],
    currentPath: current[1].toFields(),
    size,
    lastLeaf,
    lastLeafCurrentPath: last[1].toFields(),
  });
  const witness = new MembershipWitness(
    L1_TO_L2_MSG_TREE_HEIGHT,
    current[0],
    path as Tuple<Fr, typeof L1_TO_L2_MSG_TREE_HEIGHT>,
  );
  await verifyL1ToL2MessageMembership(
    messageHash,
    witness,
    markConstrained(root, 'the reference block header is the root the caller verifies against'),
  );
  return witness;
}

/** The `MessageSent` event of the Aztec Inbox. */
export const INBOX_MESSAGE_SENT_EVENT = parseAbiItem(
  'event MessageSent(bytes32 indexed hash, bytes32 inboxRollingHash, uint256 bucketSeq, ((address actor, uint256 chainId) sender, (bytes32 actor, uint256 version) recipient, bytes32 content, bytes32 secretHash, uint256 index) message)',
);

/**
 * An {@link L1ToL2MessageLog} that reads the `MessageSent` events of the rollup's Inbox. The index of a message in the
 * Inbox is its leaf index in the L1->L2 message tree. The search starts at the last L1 block at or before `sentBy` and
 * goes back `windowBlocks` blocks at a time, for at most `maxBlocks` blocks.
 */
export function inboxMessageLog(
  client: Pick<PublicClient, 'getBlock' | 'getLogs'>,
  inbox: Hex,
  { windowBlocks = 1_000n, maxBlocks = 1_000_000n }: { windowBlocks?: bigint; maxBlocks?: bigint } = {},
): L1ToL2MessageLog {
  return {
    async getMessageHash(leafIndex, sentBy) {
      const start = await lastL1BlockAtOrBefore(client, sentBy);
      const lowest = start > maxBlocks ? start - maxBlocks : 0n;
      for (let toBlock = start; ; ) {
        const fromBlock = toBlock - lowest >= windowBlocks ? toBlock - windowBlocks + 1n : lowest;
        const logs = await client.getLogs({
          address: inbox,
          event: INBOX_MESSAGE_SENT_EVENT,
          fromBlock,
          toBlock,
          strict: true,
        });
        const match = logs.find(log => log.args.message.index === leafIndex);
        if (match) {
          return Fr.fromHexString(match.args.hash);
        }
        // Inbox indices increase with the L1 block, so an older message means the search went past the leaf.
        if (logs.some(log => log.args.message.index < leafIndex) || fromBlock === lowest) {
          throw new Error(`No Inbox MessageSent event for L1->L2 leaf ${leafIndex} in L1 blocks ${lowest}-${start}`);
        }
        toBlock = fromBlock - 1n;
      }
    },
  };
}

/** An {@link inboxMessageLog} of the Inbox the portal names, read through the portal's L1 client. */
export function portalInboxMessageLog(portal: Pick<OxidePortalContract, 'client' | 'getInbox'>): L1ToL2MessageLog {
  return {
    async getMessageHash(leafIndex, sentBy) {
      const inbox = await portal.getInbox();
      return await inboxMessageLog(portal.client, inbox.toString()).getMessageHash(leafIndex, sentBy);
    },
  };
}

/** The length of an L1 slot. L1 makes at most one block per slot. */
const L1_SLOT_SECONDS = 12n;

/**
 * The last L1 block with a timestamp at or before `timestamp`. Because L1 makes at most one block per slot, the answer
 * is no more blocks behind the latest block than there are slots between their timestamps. The search reads the block
 * that many blocks back and bisects from it up to the latest block. On a chain that makes blocks faster than one per
 * slot, it first steps back from that block in doubling steps. Many L1 RPCs no longer serve old blocks or the blocks
 * before the merge.
 */
async function lastL1BlockAtOrBefore(client: Pick<PublicClient, 'getBlock'>, timestamp: bigint): Promise<bigint> {
  const isAtOrBefore = async (blockNumber: bigint) => (await client.getBlock({ blockNumber })).timestamp <= timestamp;
  const latest = await client.getBlock();
  if (latest.timestamp <= timestamp) {
    return latest.number;
  }
  const slots = (latest.timestamp - timestamp + L1_SLOT_SECONDS - 1n) / L1_SLOT_SECONDS;
  let high = latest.number - 1n;
  let low = latest.number > slots ? latest.number - slots : 0n;
  for (let step = 1n; low > 0n && !(await isAtOrBefore(low)); step *= 2n) {
    high = low - 1n;
    low = low > step ? low - step : 0n;
  }
  while (low < high) {
    const middle = (low + high + 1n) / 2n;
    if (await isAtOrBefore(middle)) {
      low = middle;
    } else {
      high = middle - 1n;
    }
  }
  return low;
}
