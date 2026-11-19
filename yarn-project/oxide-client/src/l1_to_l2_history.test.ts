import { Fr } from '@aztec-labs/aztec.js/fields';
import { L1_TO_L2_MSG_TREE_HEIGHT } from '@aztec-labs/constants';
import { InboxArtifact } from '@aztec-labs/ethereum/l1-artifacts';
import type { Tuple } from '@aztec-labs/foundation/serialize';
import { MembershipWitness } from '@aztec-labs/foundation/trees';
import { MerkleTreeId, type MerkleTreeWriteOperations } from '@aztec-labs/stdlib/trees';
import type { BlockHeader } from '@aztec-labs/stdlib/tx';
import { NativeWorldStateService } from '@aztec-labs/world-state/native';

import { markConstrained } from '@oxide/oxide-lib/constrained.js';
import { verifyL1ToL2MessageMembership } from '@oxide/oxide-lib/membership.js';

import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { type AbiEvent, toEventSelector } from 'viem';

import type { ChainDataSource } from './chain_data_source.js';
import {
  INBOX_MESSAGE_SENT_EVENT,
  type L1ToL2MessageLog,
  fetchHistoricalL1ToL2MessageWitness,
  inboxMessageLog,
  rebuildL1ToL2SiblingPath,
} from './l1_to_l2_history.js';

const TREE = MerkleTreeId.L1_TO_L2_MESSAGE_TREE;
const OLD_SIZES = [1, 2, 3, 7, 8, 9, 100, 1023, 1024, 1025, 3000].map(BigInt);

type OldTree = { size: bigint; root: Fr; paths: Map<bigint, Fr[]> };

describe('L1->L2 witness of an old tree size', () => {
  let worldState: NativeWorldStateService;
  let fork: MerkleTreeWriteOperations;
  const leaves: Fr[] = [];
  const oldTrees: OldTree[] = [];

  const treeInfo = async () => {
    const info = await fork.getTreeInfo(TREE);
    return { size: info.size, root: Fr.fromBuffer(info.root) };
  };
  const pathOf = async (index: bigint) => (await fork.getSiblingPath(TREE, index)).toFields();
  const append = async (count: number) => {
    const added = Array.from({ length: count }, () => Fr.random());
    leaves.push(...added);
    await fork.appendLeaves(TREE, added);
  };

  beforeAll(async () => {
    worldState = await NativeWorldStateService.tmp();
    fork = await worldState.fork();
    for (const size of OLD_SIZES) {
      await append(Number(size) - leaves.length);
      const { root } = await treeInfo();
      const indices = [0n, size / 3n, size / 2n, (size * 3n) / 4n, size - 2n, size - 1n].filter(i => i >= 0n);
      const paths = new Map<bigint, Fr[]>();
      for (const index of indices) {
        paths.set(index, await pathOf(index));
      }
      oldTrees.push({ size, root, paths });
    }
    await append(4000);
  }, 120_000);

  afterAll(async () => {
    await fork?.close();
    await worldState?.close();
  });

  it('rebuilds the exact sibling path of every leaf at every older size', async () => {
    for (const { size, root, paths } of oldTrees) {
      const lastLeafCurrentPath = await pathOf(size - 1n);
      for (const [leafIndex, oldPath] of paths) {
        const currentPath = await pathOf(leafIndex);
        const rebuilt = await rebuildL1ToL2SiblingPath({
          leafIndex,
          currentPath,
          size,
          lastLeaf: leaves[Number(size - 1n)],
          lastLeafCurrentPath,
        });
        expect(rebuilt).toEqual(oldPath);
        // The current path does not prove the leaf against the old root, which is why the rebuild exists.
        expect(currentPath).not.toEqual(oldPath);
        await verifyL1ToL2MessageMembership(
          leaves[Number(leafIndex)],
          new MembershipWitness(
            L1_TO_L2_MSG_TREE_HEIGHT,
            leafIndex,
            rebuilt as Tuple<Fr, typeof L1_TO_L2_MSG_TREE_HEIGHT>,
          ),
          markConstrained(root, 'test'),
        );
      }
    }
  });

  describe('fetchHistoricalL1ToL2MessageWitness', () => {
    const chain: Pick<ChainDataSource, 'getL1ToL2MessageMembershipWitness'> = {
      getL1ToL2MessageMembershipWitness: async (_block, message) => {
        const [index] = await fork.findLeafIndices(TREE, [message]);
        return index === undefined ? undefined : [index, await fork.getSiblingPath(TREE, index)];
      },
    };
    const log = (messages: Fr[] = leaves): L1ToL2MessageLog => ({
      getMessageHash: leafIndex => Promise.resolve(messages[Number(leafIndex)]),
    });
    const referenceBlock = ({ size, root }: OldTree) =>
      ({
        state: { l1ToL2MessageTree: { root, nextAvailableLeafIndex: Number(size) } },
        globalVariables: { timestamp: 1_700_000_000n },
      }) as unknown as BlockHeader;

    it('returns a witness that verifies against the root of the reference block', async () => {
      for (const oldTree of oldTrees) {
        for (const [leafIndex, oldPath] of oldTree.paths) {
          const witness = await fetchHistoricalL1ToL2MessageWitness(
            chain,
            log(),
            leaves[Number(leafIndex)],
            referenceBlock(oldTree),
          );
          expect(witness.leafIndex).toEqual(leafIndex);
          expect(witness.siblingPath).toEqual(oldPath);
        }
      }
    });

    it('rejects a message the reference block did not have', async () => {
      const oldTree = oldTrees.at(-1)!;
      await expect(
        fetchHistoricalL1ToL2MessageWitness(chain, log(), leaves[Number(oldTree.size)], referenceBlock(oldTree)),
      ).rejects.toThrow('is not in a tree of');
    });

    it('rejects a log that gives the wrong last message', async () => {
      const oldTree = oldTrees.at(-1)!;
      const shifted = [...leaves.slice(1), Fr.random()];
      await expect(
        fetchHistoricalL1ToL2MessageWitness(chain, log(shifted), leaves[0], referenceBlock(oldTree)),
      ).rejects.toThrow(`is not at leaf ${oldTree.size - 1n}`);
    });

    it('rejects a reference block whose root the rebuilt path does not reach', async () => {
      const oldTree = oldTrees.at(-1)!;
      await expect(
        fetchHistoricalL1ToL2MessageWitness(chain, log(), leaves[0], referenceBlock({ ...oldTree, root: Fr.random() })),
      ).rejects.toThrow('Membership witness verification failed');
    });
  });
});

describe('inboxMessageLog', () => {
  const inbox = '0x00000000000000000000000000000000000000aa';
  // One L1 block every 12 seconds; the message with index i is sent in block 10 + 7i.
  const sentBlock = (index: bigint) => 10n + 7n * index;
  const hashOf = (index: bigint) => new Fr(1000n + index);

  function makeClient(messageCount: bigint) {
    const getLogsCalls: Array<{ fromBlock: bigint; toBlock: bigint }> = [];
    const client = {
      getBlockNumber: () => Promise.resolve(10_000n),
      getBlock: ({ blockNumber }: { blockNumber: bigint }) => Promise.resolve({ timestamp: blockNumber * 12n }),
      getLogs: ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
        getLogsCalls.push({ fromBlock, toBlock });
        const logs = [];
        for (let index = 0n; index < messageCount; index++) {
          if (sentBlock(index) >= fromBlock && sentBlock(index) <= toBlock) {
            logs.push({ args: { hash: hashOf(index).toString(), message: { index } } });
          }
        }
        return Promise.resolve(logs);
      },
    };
    return { client: client as unknown as Parameters<typeof inboxMessageLog>[0], getLogsCalls };
  }

  it('declares the MessageSent event of the Inbox ABI', () => {
    const event = InboxArtifact.contractAbi.find(
      item => item.type === 'event' && item.name === 'MessageSent',
    ) as AbiEvent;
    expect(toEventSelector(INBOX_MESSAGE_SENT_EVENT)).toEqual(toEventSelector(event));
  });

  it('finds a message by scanning back from the last block at or before the sent-by time', async () => {
    const { client, getLogsCalls } = makeClient(400n);
    const messageLog = inboxMessageLog(client, inbox, { windowBlocks: 100n });
    const sentBy = sentBlock(300n) * 12n + 5n;
    await expect(messageLog.getMessageHash(42n, sentBy)).resolves.toEqual(hashOf(42n));
    expect(getLogsCalls[0].toBlock).toEqual(sentBlock(300n));
    expect(getLogsCalls.every(({ fromBlock, toBlock }) => toBlock - fromBlock < 100n)).toBe(true);
  });

  it('throws once the search passes the leaf index', async () => {
    const { client } = makeClient(400n);
    const messageLog = inboxMessageLog(client, inbox, { windowBlocks: 100n });
    // Message 350 was sent after the sent-by time, so the search reaches older messages first.
    await expect(messageLog.getMessageHash(350n, sentBlock(300n) * 12n)).rejects.toThrow(
      'No Inbox MessageSent event for L1->L2 leaf 350',
    );
  });

  it('throws when no event exists in the searched range', async () => {
    const { client } = makeClient(0n);
    const messageLog = inboxMessageLog(client, inbox, { windowBlocks: 100n, maxBlocks: 500n });
    await expect(messageLog.getMessageHash(0n, 50_000n)).rejects.toThrow('No Inbox MessageSent event');
  });
});
