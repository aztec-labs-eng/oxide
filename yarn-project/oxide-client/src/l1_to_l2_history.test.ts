import { Fr } from '@aztec-labs/aztec.js/fields';
import { L1_TO_L2_MSG_TREE_HEIGHT } from '@aztec-labs/constants';
import { InboxArtifact } from '@aztec-labs/ethereum/l1-artifacts';
import type { Tuple } from '@aztec-labs/foundation/serialize';
import { MembershipWitness } from '@aztec-labs/foundation/trees';
import { MerkleTreeId, type MerkleTreeWriteOperations } from '@aztec-labs/stdlib/trees';
import { NativeWorldStateService } from '@aztec-labs/world-state/native';

import { markConstrained } from '@oxide/oxide-lib/constrained.js';
import { verifyL1ToL2MessageMembership } from '@oxide/oxide-lib/membership.js';

import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { type AbiEvent, toEventSelector } from 'viem';

import { INBOX_MESSAGE_SENT_EVENT, rebuildL1ToL2SiblingPath } from './l1_to_l2_history.js';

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
});

describe('INBOX_MESSAGE_SENT_EVENT', () => {
  it('declares the MessageSent event of the Inbox ABI', () => {
    const event = InboxArtifact.contractAbi.find(
      item => item.type === 'event' && item.name === 'MessageSent',
    ) as AbiEvent;
    expect(toEventSelector(INBOX_MESSAGE_SENT_EVENT)).toEqual(toEventSelector(event));
  });
});
