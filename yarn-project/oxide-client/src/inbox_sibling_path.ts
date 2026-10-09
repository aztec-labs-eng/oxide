import { Fr } from '@aztec/aztec.js/fields';
import { L1_TO_L2_MSG_SUBTREE_HEIGHT } from '@aztec/constants';
import type { InboxContract } from '@aztec/ethereum/contracts';
import { MerkleTreeCalculator, shaMerkleHash } from '@aztec/foundation/trees';

const SUBTREE_SIZE = 1n << BigInt(L1_TO_L2_MSG_SUBTREE_HEIGHT);

/** L1 blocks per `MessageSent` read. Public RPC nodes refuse a log read over a larger block range. */
const L1_LOG_PAGE = 10_000n;

/** The L1 reads of {@link buildInboxSiblingPath}: the Inbox messages of a block range, and the latest block. */
export type InboxMessageSource = Pick<InboxContract, 'getMessageSentEvents'> & {
  client: Pick<InboxContract['client'], 'getBlockNumber'>;
};

/**
 * Builds the sibling path of a deposit message in the Inbox tree of its checkpoint. The portal verifies the path
 * against the Inbox root of that checkpoint when it refunds an unprocessed deposit. The reads start at the L1 block of
 * the deposit. They go back to the first message of the checkpoint, and forward to the last message of the
 * checkpoint or to the latest L1 block. Throws if the reads do not give each message of the checkpoint up to the
 * deposit message. While the checkpoint takes new messages, each new message changes its root, and the portal
 * refuses a path that does not include the message. Build the path again to retry.
 */
export async function buildInboxSiblingPath(
  inbox: InboxMessageSource,
  deposit: { messageLeafIndex: bigint; l1BlockNumber: bigint },
): Promise<Fr[]> {
  const firstIndex = deposit.messageLeafIndex - (deposit.messageLeafIndex % SUBTREE_SIZE);
  const endIndex = firstIndex + SUBTREE_SIZE;
  const leaves = new Map<bigint, Fr>();
  /** Keeps the messages of the checkpoint, and returns the leaf indexes of all messages in the range. */
  const read = async (fromBlock: bigint, toBlock: bigint): Promise<bigint[]> => {
    const logs = await inbox.getMessageSentEvents(fromBlock, toBlock);
    for (const { args } of logs) {
      if (args.index >= firstIndex && args.index < endIndex) {
        leaves.set(args.index, args.leaf);
      }
    }
    return logs.map(log => log.args.index);
  };

  for (let toBlock = deposit.l1BlockNumber; toBlock >= 0n && !leaves.has(firstIndex); toBlock -= L1_LOG_PAGE) {
    const indexes = await read(toBlock < L1_LOG_PAGE ? 0n : toBlock - L1_LOG_PAGE + 1n, toBlock);
    if (indexes.some(index => index < firstIndex)) {
      break;
    }
  }
  const latest = await inbox.client.getBlockNumber();
  for (let fromBlock = deposit.l1BlockNumber + 1n; fromBlock <= latest; fromBlock += L1_LOG_PAGE) {
    const toBlock = fromBlock + L1_LOG_PAGE - 1n < latest ? fromBlock + L1_LOG_PAGE - 1n : latest;
    const indexes = await read(fromBlock, toBlock);
    if (indexes.some(index => index >= endIndex)) {
      break;
    }
  }

  const lastIndex = [...leaves.keys()].reduce((last, index) => (index > last ? index : last), deposit.messageLeafIndex);
  const ordered: Buffer[] = [];
  for (let index = firstIndex; leaves.has(index); index++) {
    ordered.push(leaves.get(index)!.toBuffer());
  }
  if (BigInt(ordered.length) <= lastIndex - firstIndex) {
    throw new Error(`The L1 Inbox logs do not have each message from leaf index ${firstIndex} to ${lastIndex}`);
  }
  const calculator = await MerkleTreeCalculator.create(L1_TO_L2_MSG_SUBTREE_HEIGHT, undefined, (left, right) =>
    Promise.resolve(shaMerkleHash(left, right)),
  );
  const tree = await calculator.computeTree(ordered);
  return tree.getSiblingPath(Number(deposit.messageLeafIndex - firstIndex)).map(node => Fr.fromBuffer(node));
}
