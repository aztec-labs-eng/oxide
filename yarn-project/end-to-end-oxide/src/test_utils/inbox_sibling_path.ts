// Reconstruct an L1 Inbox sibling path from `MessageSent` events. The L1 Inbox stores per-checkpoint
// sha256-truncated frontier subtrees but does not expose a sibling-path query on its own ABI, so the
// `withdrawUnprocessedMessage` path of TEEPortal expects callers to rebuild the path off-chain from
// the event log. This helper does that for tests: query every MessageSent in the inbox's life
// (test env is short-lived), keep just the ones for the deposit's checkpoint, sort by global index,
// rebuild a height-`L1_TO_L2_MSG_SUBTREE_HEIGHT` sha-merkle tree, and return the path for the
// deposit's leaf.
import { L1_TO_L2_MSG_SUBTREE_HEIGHT } from '@aztec/constants';
import { InboxContract } from '@aztec/ethereum/contracts';
import { Fr } from '@aztec/foundation/curves/bn254';
import { MerkleTreeCalculator, shaMerkleHash } from '@aztec/foundation/trees';

/** Subtree-internal capacity. Matches `1 << L1_TO_L2_MSG_SUBTREE_HEIGHT` (1024). */
const SUBTREE_SIZE = 1 << L1_TO_L2_MSG_SUBTREE_HEIGHT;

/**
 * Build the L1 Inbox sibling path proving `messageLeaf` (the deposit's L1->L2 message hash) sits at
 * `messageLeafIndex % SUBTREE_SIZE` in the checkpoint subtree whose root equals
 * `INBOX.getRoot(checkpointNumber)`, with `checkpointNumber = (messageLeafIndex / SUBTREE_SIZE) +
 * INITIAL_CHECKPOINT_NUMBER`. The portal's `_verifyInboxMembership` derives that checkpoint number
 * and root the same way; the path here is the missing piece a caller passes to
 * `TEEPortal.withdrawUnprocessedMessage`.
 *
 * Pulls every `MessageSent` event from genesis to `latest` — fine in the e2e fixture (a few
 * thousand events at most). Filter the events to just the deposit's checkpoint, sort by the
 * inbox-assigned global `index`, and reconstruct the height-`SUBTREE_SIZE` sha-truncated merkle
 * tree the inbox builds on-chain. The tree's `getSiblingPath` returns the path against zero-padded
 * siblings for empty positions, which matches the inbox's frontier tree under the same hash.
 */
export async function buildInboxSiblingPath(inbox: InboxContract, messageLeafIndex: bigint): Promise<Fr[]> {
  const subtreeIndex = Number(messageLeafIndex % BigInt(SUBTREE_SIZE));
  const checkpointNumber = messageLeafIndex / BigInt(SUBTREE_SIZE) + 1n;

  // Filter to events for this checkpoint, sorted by their global insertion index (== subtree
  // position offset by `(checkpointNumber - 1) * SUBTREE_SIZE`).
  const events = await inbox.getMessageSentEvents(0n, await inbox.client.getBlockNumber());
  const subtreeEvents = events
    .filter(e => BigInt(e.args.checkpointNumber) === checkpointNumber)
    .sort((a, b) => Number(a.args.index - b.args.index));

  const leaves = subtreeEvents.map(e => e.args.leaf.toBuffer());
  const calculator = await MerkleTreeCalculator.create(L1_TO_L2_MSG_SUBTREE_HEIGHT, undefined, (l, r) =>
    Promise.resolve(shaMerkleHash(l, r)),
  );
  const tree = await calculator.computeTree(leaves);
  return tree.getSiblingPath(subtreeIndex).map(buf => Fr.fromBuffer(buf));
}
