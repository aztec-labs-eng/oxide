import { L1_TO_L2_MSG_SUBTREE_HEIGHT } from '@aztec-labs/constants';
import { InboxContract } from '@aztec-labs/ethereum/contracts';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { MerkleTreeCalculator, shaMerkleHash } from '@aztec-labs/foundation/trees';

const SUBTREE_SIZE = 1 << L1_TO_L2_MSG_SUBTREE_HEIGHT;

/** The Inbox checkpoint that holds the L1-to-L2 message at `messageLeafIndex`. */
export function inboxCheckpointOf(messageLeafIndex: bigint): bigint {
  return messageLeafIndex / BigInt(SUBTREE_SIZE) + 1n;
}

export async function buildInboxSiblingPath(inbox: InboxContract, messageLeafIndex: bigint): Promise<Fr[]> {
  const subtreeIndex = Number(messageLeafIndex % BigInt(SUBTREE_SIZE));
  const checkpointNumber = inboxCheckpointOf(messageLeafIndex);

  const logs = await inbox
    .getContract()
    .getEvents.MessageSent({ checkpointNumber }, { fromBlock: 0n, toBlock: 'latest' });
  // We sort the leaves to guarantee that the subtree is build correctly.
  const leaves = logs
    .sort((a, b) => Number(a.args.index! - b.args.index!))
    .map(log => Fr.fromString(log.args.hash!).toBuffer());

  const calculator = await MerkleTreeCalculator.create(L1_TO_L2_MSG_SUBTREE_HEIGHT, undefined, (l, r) =>
    Promise.resolve(shaMerkleHash(l, r)),
  );
  const tree = await calculator.computeTree(leaves);
  return tree.getSiblingPath(subtreeIndex).map(buf => Fr.fromBuffer(buf));
}
