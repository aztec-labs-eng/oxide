import { L1_TO_L2_MSG_SUBTREE_HEIGHT } from '@aztec/constants';

const SUBTREE_SIZE = 1 << L1_TO_L2_MSG_SUBTREE_HEIGHT;

/** The Inbox checkpoint that holds the L1-to-L2 message at `messageLeafIndex`. */
export function inboxCheckpointOf(messageLeafIndex: bigint): bigint {
  return messageLeafIndex / BigInt(SUBTREE_SIZE) + 1n;
}
