import { Fr } from '@aztec/aztec.js/fields';
import { L1_TO_L2_MSG_SUBTREE_HEIGHT } from '@aztec/constants';
import { MerkleTreeCalculator, computeRootFromSiblingPath, shaMerkleHash } from '@aztec/foundation/trees';

import { beforeEach, describe, expect, it, jest } from '@jest/globals';

import { type InboxMessageSource, buildInboxSiblingPath } from './inbox_sibling_path.js';

const sha = (left: Buffer, right: Buffer) => Promise.resolve(shaMerkleHash(left, right));

/** A message that the L1 Inbox inserted. */
interface InboxMessage {
  index: bigint;
  leaf: Fr;
  l1BlockNumber: bigint;
}

// The deposit is the fourth message of the second Inbox checkpoint, which holds leaf indexes 1024 to 2047.
const DEPOSIT = { messageLeafIndex: 1027n, l1BlockNumber: 75_000n };
const CHECKPOINT_BLOCKS = new Map([
  [1024n, 60_000n],
  [1025n, 69_000n],
  [1026n, 71_000n],
  [1027n, DEPOSIT.l1BlockNumber],
  [1028n, 76_000n],
  [1029n, 90_000n],
]);
const OTHER_CHECKPOINT_BLOCKS = new Map([
  [1022n, 50_000n],
  [1023n, 50_100n],
  [2048n, 95_000n],
]);

describe('buildInboxSiblingPath', () => {
  let messages: InboxMessage[];
  let getMessageSentEvents: jest.Mock<(fromBlock: bigint, toBlock: bigint) => Promise<unknown>>;
  let inbox: InboxMessageSource;

  beforeEach(() => {
    messages = [...CHECKPOINT_BLOCKS, ...OTHER_CHECKPOINT_BLOCKS].map(([index, l1BlockNumber]) => ({
      index,
      leaf: Fr.random(),
      l1BlockNumber,
    }));
    getMessageSentEvents = jest.fn((fromBlock: bigint, toBlock: bigint) =>
      Promise.resolve(
        messages
          .filter(m => m.l1BlockNumber >= fromBlock && m.l1BlockNumber <= toBlock)
          .map(m => ({ args: { index: m.index, leaf: m.leaf } })),
      ),
    );
    inbox = {
      getMessageSentEvents,
      client: { getBlockNumber: () => Promise.resolve(200_000n) },
    } as unknown as InboxMessageSource;
  });

  it('proves the deposit message against the root of all the messages of its checkpoint', async () => {
    const checkpointLeaves = messages.filter(m => CHECKPOINT_BLOCKS.has(m.index)).map(m => m.leaf.toBuffer());
    const calculator = await MerkleTreeCalculator.create(L1_TO_L2_MSG_SUBTREE_HEIGHT, undefined, sha);
    const checkpointRoot = await calculator.computeTreeRoot(checkpointLeaves);

    const path = await buildInboxSiblingPath(inbox, DEPOSIT);

    const root = await computeRootFromSiblingPath(
      checkpointLeaves[3],
      path.map(node => node.toBuffer()),
      3,
      sha,
    );
    expect(root).toEqual(checkpointRoot);
  });

  it('reads the L1 Inbox in pages of 10,000 blocks, and stops at the first and the last message of the checkpoint', async () => {
    await buildInboxSiblingPath(inbox, DEPOSIT);

    expect(getMessageSentEvents.mock.calls).toEqual([
      [65_001n, 75_000n],
      [55_001n, 65_000n],
      [75_001n, 85_000n],
      [85_001n, 95_000n],
    ]);
  });

  it('stops reading back at a message of the previous checkpoint if the first message of the checkpoint is missing', async () => {
    messages = messages.filter(m => m.index !== 1024n);

    await expect(buildInboxSiblingPath(inbox, DEPOSIT)).rejects.toThrow();
    expect(getMessageSentEvents.mock.calls).toEqual([
      [65_001n, 75_000n],
      [55_001n, 65_000n],
      [45_001n, 55_000n],
      [75_001n, 85_000n],
      [85_001n, 95_000n],
    ]);
  });

  it.each([
    ['a message after the deposit message', [1028n], 1029n],
    ['the deposit message', [1027n, 1028n, 1029n], 1027n],
  ])('refuses to build the path if the L1 Inbox logs do not have %s', async (_, missing, lastIndex) => {
    messages = messages.filter(m => !missing.includes(m.index));

    await expect(buildInboxSiblingPath(inbox, DEPOSIT)).rejects.toThrow(
      `The L1 Inbox logs do not have each message from leaf index 1024 to ${lastIndex}`,
    );
  });
});
