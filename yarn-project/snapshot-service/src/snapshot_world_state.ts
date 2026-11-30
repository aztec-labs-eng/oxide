import { INITIAL_L2_BLOCK_NUM } from '@aztec-labs/constants';
import { BlockNumber } from '@aztec-labs/foundation/branded-types';
import { type Logger, createLogger } from '@aztec-labs/foundation/log';
import type { L2Block } from '@aztec-labs/stdlib/block';
import { MerkleTreeId } from '@aztec-labs/stdlib/trees';
import { NativeWorldStateService, WORLD_STATE_DIR, type WorldStateTreeMapSizes } from '@aztec-labs/world-state';

import { rm } from 'fs/promises';
import { join } from 'path';

import type { SnapshotDataSource } from './snapshot_data_source.js';
import { DEFAULT_MAP_SIZE_KB } from './snapshot_database.js';
import { type SnapshotMeta, toGenesisData } from './snapshot_meta.js';

/** Blocks read from the store per round of the population pass. */
const BLOCK_PAGE = 50;

export interface WorldStateTreesOptions {
  /** Root of the snapshot. The trees live in the `world_state` subdirectory that aztec names. */
  dataDir: string;
  meta: SnapshotMeta;
  /** Defaults to {@link DEFAULT_MAP_SIZE_KB} per tree. */
  mapSizeKb?: number;
}

/**
 * Opens the five world-state trees of a snapshot, at whatever block they already hold.
 *
 * The trees are derived from the archiver stores, so they can always be rebuilt. {@link buildWorldState} brings the
 * trees up to the pinned block; a directory that already stands there is reused as it is.
 */
export function openWorldStateTrees(options: WorldStateTreesOptions): Promise<NativeWorldStateService> {
  const mapSizeKb = options.mapSizeKb ?? DEFAULT_MAP_SIZE_KB;
  const treeMapSizes: WorldStateTreeMapSizes = {
    archiveTreeMapSizeKb: mapSizeKb,
    nullifierTreeMapSizeKb: mapSizeKb,
    noteHashTreeMapSizeKb: mapSizeKb,
    messageTreeMapSizeKb: mapSizeKb,
    publicDataTreeMapSizeKb: mapSizeKb,
  };

  return NativeWorldStateService.new(
    options.meta.nodeInfo.l1ContractAddresses.rollupAddress,
    options.dataDir,
    treeMapSizes,
    toGenesisData(options.meta.genesis),
  );
}

/** Deletes a snapshot's world-state trees, which can be rebuilt from the archiver stores. */
export async function deleteWorldStateTrees(dataDir: string): Promise<void> {
  await rm(join(dataDir, WORLD_STATE_DIR), { recursive: true, force: true });
}

/** Checks that the trees belong to the capture, then grows them to the pinned block. */
export async function buildWorldState(
  worldState: NativeWorldStateService,
  dataSource: SnapshotDataSource,
  meta: SnapshotMeta,
  logger: Logger = createLogger('snapshot-service:world-state'),
): Promise<void> {
  await assertGenesisMatchesCapture(worldState, dataSource, meta);
  await populateWorldState(worldState, dataSource, meta.pinnedBlockNumber, logger);
}

/** Applies every captured block the trees do not hold yet, up to the pinned block, checking each one as it lands. */
async function populateWorldState(
  worldState: NativeWorldStateService,
  dataSource: SnapshotDataSource,
  pinnedBlockNumber: BlockNumber,
  logger: Logger,
): Promise<void> {
  const { unfinalizedBlockNumber: synced } = await worldState.getStatusSummary();
  if (synced > pinnedBlockNumber) {
    throw new Error(
      `Snapshot world state stands at block ${synced}, above the pinned block ${pinnedBlockNumber}. It does not ` +
        `belong to this capture.`,
    );
  }
  if (synced === pinnedBlockNumber) {
    await assertTreesBelongToCapture(worldState, dataSource, pinnedBlockNumber);
    logger.info(`Snapshot world state is at the pinned block ${pinnedBlockNumber}`);
    return;
  }

  logger.info(`Building snapshot world state from block ${synced + 1} to ${pinnedBlockNumber}`);
  let prevLeafCount = await l1ToL2LeafCountBefore(dataSource, BlockNumber(synced + 1));
  for (let from = Number(synced) + 1; from <= Number(pinnedBlockNumber); from += BLOCK_PAGE) {
    const limit = Math.min(BLOCK_PAGE, Number(pinnedBlockNumber) - from + 1);
    const blocks = await dataSource.getBlocks({ from: BlockNumber(from), limit });
    if (blocks.length !== limit) {
      throw new Error(`Snapshot holds ${blocks.length} of the ${limit} blocks expected from block ${from}`);
    }
    for (const block of blocks) {
      // Each block inserts its own range of L1-to-L2 messages: the messages between its parent's message tree leaf
      // count and its own. This mirrors the node's world-state synchronizer.
      const blockLeafCount = BigInt(block.header.state.l1ToL2MessageTree.nextAvailableLeafIndex);
      const messages =
        blockLeafCount > prevLeafCount
          ? await dataSource.getL1ToL2MessagesBetweenLeafCounts(prevLeafCount, blockLeafCount)
          : [];
      prevLeafCount = blockLeafCount;
      await worldState.handleL2BlockAndMessages(block, messages);
      await assertBlockMatchesTrees(worldState, block);
    }
    logger.verbose(`Applied blocks ${from} to ${from + blocks.length - 1} to the snapshot world state`);
  }
}

/** The L1-to-L2 message tree leaf count as of the block before `blockNumber`, which is zero before the first block. */
async function l1ToL2LeafCountBefore(dataSource: SnapshotDataSource, blockNumber: BlockNumber): Promise<bigint> {
  if (blockNumber <= INITIAL_L2_BLOCK_NUM) {
    return 0n;
  }
  const parent = await dataSource.getBlockData({ number: BlockNumber(blockNumber - 1) });
  if (!parent) {
    throw new Error(`Snapshot holds no block ${blockNumber - 1}, the parent of block ${blockNumber}`);
  }
  return BigInt(parent.header.state.l1ToL2MessageTree.nextAvailableLeafIndex);
}

/**
 * Checks trees that already stand at the pinned block against the pinned block's header, without replaying the blocks
 * before it. A bundle ships such trees so that recovery can skip the replay.
 */
export async function assertWorldStateAtPinnedBlock(
  worldState: NativeWorldStateService,
  dataSource: SnapshotDataSource,
  meta: SnapshotMeta,
): Promise<void> {
  await assertGenesisMatchesCapture(worldState, dataSource, meta);
  const { unfinalizedBlockNumber: synced } = await worldState.getStatusSummary();
  if (synced !== meta.pinnedBlockNumber) {
    throw new Error(
      `Snapshot world state stands at block ${synced}, not at the pinned block ${meta.pinnedBlockNumber}. Replay ` +
        `the blocks to build the trees.`,
    );
  }
  const [pinnedBlock] = await dataSource.getBlocks({ from: meta.pinnedBlockNumber, limit: 1 });
  if (!pinnedBlock) {
    throw new Error(`Snapshot holds no block ${meta.pinnedBlockNumber}, which its meta pins it at.`);
  }
  await assertBlockMatchesTrees(worldState, pinnedBlock);
}

/** Checks that trees which already stand at the pinned block are the trees of this capture. */
async function assertTreesBelongToCapture(
  worldState: NativeWorldStateService,
  dataSource: SnapshotDataSource,
  pinnedBlockNumber: BlockNumber,
): Promise<void> {
  const pinnedBlock = await dataSource.getBlockData({ number: pinnedBlockNumber });
  if (!pinnedBlock) {
    throw new Error(`Snapshot holds no block ${pinnedBlockNumber}, which its meta pins it at.`);
  }
  const leaf = await worldState
    .getSnapshot(pinnedBlockNumber)
    .getLeafValue(MerkleTreeId.ARCHIVE, BigInt(pinnedBlockNumber));
  if (leaf?.toString() !== pinnedBlock.blockHash.toString()) {
    throw new Error(
      `Snapshot world state holds ${leaf ?? 'no leaf'} in the archive at block ${pinnedBlockNumber}, but the ` +
        `captured block ${pinnedBlockNumber} hashes to ${pinnedBlock.blockHash}. These trees were built from a ` +
        `different capture. Delete the world_state directory to build them again.`,
    );
  }
}

/** Checks the four state trees and the archive tree against what the block commits to. */
export async function assertBlockMatchesTrees(worldState: NativeWorldStateService, block: L2Block): Promise<void> {
  const snapshot = worldState.getSnapshot(block.number);
  const state = await snapshot.getStateReference();
  const expected = block.header.state;
  const mismatches = [
    ['note hash tree', state.partial.noteHashTree, expected.partial.noteHashTree],
    ['nullifier tree', state.partial.nullifierTree, expected.partial.nullifierTree],
    ['public data tree', state.partial.publicDataTree, expected.partial.publicDataTree],
    ['L1 to L2 message tree', state.l1ToL2MessageTree, expected.l1ToL2MessageTree],
  ] as const;
  for (const [name, built, committed] of mismatches) {
    if (!built.root.equals(committed.root)) {
      throw new Error(
        `Snapshot ${name} root mismatch at block ${block.number}: built ${built.root}, block header ${committed.root}`,
      );
    }
    if (built.nextAvailableLeafIndex !== committed.nextAvailableLeafIndex) {
      throw new Error(
        `Snapshot ${name} size mismatch at block ${block.number}: built ${built.nextAvailableLeafIndex}, block ` +
          `header ${committed.nextAvailableLeafIndex}`,
      );
    }
  }

  const archive = await snapshot.getTreeInfo(MerkleTreeId.ARCHIVE);
  if (!block.archive.root.toBuffer().equals(archive.root)) {
    throw new Error(
      `Snapshot archive root mismatch at block ${block.number}: built ${archive.root.toString('hex')}, block ` +
        `${block.archive.root}`,
    );
  }
  if (BigInt(block.archive.nextAvailableLeafIndex) !== archive.size) {
    throw new Error(
      `Snapshot archive size mismatch at block ${block.number}: built ${archive.size}, block ` +
        `${block.archive.nextAvailableLeafIndex}`,
    );
  }
}

/**
 * The trees must start where the capture recorded, or every witness they produce is anchored on the wrong genesis.
 */
async function assertGenesisMatchesCapture(
  worldState: NativeWorldStateService,
  dataSource: SnapshotDataSource,
  meta: SnapshotMeta,
): Promise<void> {
  const initialBlockHash = await worldState.getInitialHeader().hash();
  if (!initialBlockHash.equals(meta.genesisBlockHash)) {
    throw new Error(
      `Snapshot world state genesis block hash ${initialBlockHash} does not match the captured ` +
        `${meta.genesisBlockHash}. The captured genesis state is wrong or incomplete.`,
    );
  }
  // Check the genesis archive root against the archive that block 1 commits to, which is the archive as of block 0.
  const firstBlock = await dataSource.getBlockData({ number: BlockNumber(1) });
  if (firstBlock && !firstBlock.header.lastArchive.root.equals(meta.genesisArchiveRoot)) {
    throw new Error(
      `Captured genesis archive root ${meta.genesisArchiveRoot} does not match the archive block 1 builds on ` +
        `(${firstBlock.header.lastArchive.root}).`,
    );
  }
}
