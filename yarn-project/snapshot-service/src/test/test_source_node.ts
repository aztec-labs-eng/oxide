import {
  BlockNumber,
  type CheckpointNumber,
  IndexWithinCheckpoint,
  TreeLeafIndex,
} from '@aztec-labs/foundation/branded-types';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { type BlockData, type BlockParameter, L2Block } from '@aztec-labs/stdlib/block';
import type { CheckpointData } from '@aztec-labs/stdlib/checkpoint';
import {
  AppendOnlyTreeSnapshot,
  MerkleTreeId,
  type NullifierMembershipWitness,
  type PublicDataWitness,
} from '@aztec-labs/stdlib/trees';
import { NativeWorldStateService } from '@aztec-labs/world-state';

import type { CaptureSources, SnapshotSourceNode } from '../capture.js';
import { toGenesisData } from '../snapshot_meta.js';
import { INBOX_MESSAGE_L1_BLOCK_OFFSET, type TestSnapshot, inboxMessages } from './test_snapshot.js';

/**
 * An archival node over a {@link TestSnapshot}'s synthetic chain, so a capture can be driven end to end without a
 * rollup. The block-0 reads that genesis discovery walks come from a world state opened at the same genesis, which
 * is what a real node answers them from. The Inbox honors the requested L1 block range, as the real scanner does,
 * so a capture that asks for the wrong L1 blocks misses messages here too; the ranges it asked for are recorded in
 * `inboxCalls` for tests to assert on.
 */
export async function createTestCaptureSources(
  fixture: TestSnapshot,
): Promise<CaptureSources & { close(): Promise<void>; inboxCalls: { fromL1Block: bigint; toL1Block: bigint }[] }> {
  const genesisWorldState = await NativeWorldStateService.ephemeral(toGenesisData(fixture.meta.genesis));
  const inboxCalls: { fromL1Block: bigint; toL1Block: bigint }[] = [];
  const messages = inboxMessages(fixture.messages);
  return {
    node: new TestSourceNode(fixture, genesisWorldState),
    inbox: {
      getMessages: (fromL1Block, toL1Block) => {
        inboxCalls.push({ fromL1Block, toL1Block });
        return Promise.resolve(
          messages.filter(message => message.l1BlockNumber >= fromL1Block && message.l1BlockNumber <= toL1Block),
        );
      },
    },
    outbox: { getRoots: () => Promise.resolve(fixture.outboxRoots) },
    l1BlockNumber: BigInt(INBOX_MESSAGE_L1_BLOCK_OFFSET + fixture.checkpoints.length),
    inboxCalls,
    close: () => genesisWorldState.close(),
  };
}

/** Serves the reads a capture makes, from the chain a fixture built. */
class TestSourceNode implements SnapshotSourceNode {
  constructor(
    private readonly fixture: TestSnapshot,
    private readonly genesisWorldState: NativeWorldStateService,
  ) {}

  getNodeInfo() {
    return Promise.resolve(this.fixture.meta.nodeInfo);
  }

  getL1Constants() {
    return Promise.resolve(this.fixture.meta.l1Constants);
  }

  getBlockNumber() {
    return Promise.resolve(this.fixture.meta.pinnedBlockNumber);
  }

  getCheckpointNumber() {
    return Promise.resolve(this.fixture.meta.pinnedCheckpointNumber);
  }

  async getBlockData(param: BlockParameter): Promise<BlockData | undefined> {
    if (Number(param) === 0) {
      const header = this.genesisWorldState.getInitialHeader();
      return {
        header,
        archive: new AppendOnlyTreeSnapshot(this.fixture.meta.genesisArchiveRoot, TreeLeafIndex(1)),
        blockHash: await header.hash(),
        checkpointNumber: 0 as CheckpointNumber,
        indexWithinCheckpoint: IndexWithinCheckpoint(0),
      };
    }
    const block = this.blockAt(BlockNumber(Number(param)));
    return (
      block && {
        header: block.header,
        archive: block.archive,
        blockHash: await block.hash(),
        checkpointNumber: block.checkpointNumber,
        indexWithinCheckpoint: block.indexWithinCheckpoint,
      }
    );
  }

  getBlocks(from: BlockNumber, limit: number) {
    const blocks: L2Block[] = [];
    for (let number = Number(from); number < Number(from) + limit; number++) {
      const block = this.blockAt(BlockNumber(number));
      if (!block) {
        break;
      }
      blocks.push(block);
    }
    return Promise.all(
      blocks.map(async block => ({
        header: block.header,
        archive: block.archive,
        hash: await block.hash(),
        checkpointNumber: block.checkpointNumber,
        indexWithinCheckpoint: block.indexWithinCheckpoint,
        number: block.number,
        body: block.body,
      })),
    ) as never;
  }

  /**
   * Walks the checkpoints from `from` upwards and stops at the first one it does not hold, which is what the real
   * block store does. A filter on `>= from` would instead skip a gap and answer with a later checkpoint, hiding the
   * very thing a capture has to notice.
   */
  getCheckpointsData(query: { from: CheckpointNumber; limit: number }): Promise<CheckpointData[]> {
    const checkpoints: CheckpointData[] = [];
    for (let number = Number(query.from); number < Number(query.from) + query.limit; number++) {
      const published = this.fixture.checkpoints.find(candidate => candidate.checkpoint.number === number);
      if (!published) {
        break;
      }
      checkpoints.push({
        checkpointNumber: published.checkpoint.number,
        header: published.checkpoint.header,
        archive: published.checkpoint.archive,
        checkpointOutHash: published.checkpoint.getCheckpointOutHash(),
        startBlock: published.checkpoint.blocks[0].number,
        blockCount: published.checkpoint.blocks.length,
        feeAssetPriceModifier: published.checkpoint.feeAssetPriceModifier,
        l1: published.l1,
        attestations: published.attestations,
        verbatimAttestations: published.verbatimAttestations,
      });
    }
    return Promise.resolve(checkpoints);
  }

  async getNullifierMembershipWitness(
    _block: BlockParameter,
    nullifier: Fr,
  ): Promise<NullifierMembershipWitness | undefined> {
    const db = this.genesisWorldState.getCommitted();
    const [witness] = await db.findSiblingPaths(MerkleTreeId.NULLIFIER_TREE, [nullifier.toBuffer()]);
    if (!witness) {
      return undefined;
    }
    const leafPreimage = await db.getLeafPreimage(MerkleTreeId.NULLIFIER_TREE, witness.index);
    return { index: witness.index, leafPreimage, siblingPath: witness.path } as never;
  }

  async getPublicDataWitness(_block: BlockParameter, leafSlot: Fr): Promise<PublicDataWitness | undefined> {
    const db = this.genesisWorldState.getCommitted();
    const found = await db.getPreviousValueIndex(MerkleTreeId.PUBLIC_DATA_TREE, leafSlot.toBigInt());
    if (!found) {
      return undefined;
    }
    const leafPreimage = await db.getLeafPreimage(MerkleTreeId.PUBLIC_DATA_TREE, found.index);
    const siblingPath = await db.getSiblingPath(MerkleTreeId.PUBLIC_DATA_TREE, found.index);
    return { index: found.index, leafPreimage, siblingPath } as never;
  }

  private blockAt(number: BlockNumber): L2Block | undefined {
    return this.fixture.blocks[Number(number) - 1];
  }
}
