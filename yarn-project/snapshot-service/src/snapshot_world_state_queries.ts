/**
 * Vendored from `@aztec/aztec-node@5.2.0` (`src/modules/node_world_state_queries.ts`), which is not in that package's
 * exports map — and depending on `@aztec/aztec-node` would pull a p2p stack and a prover into a package that only
 * reads a database. A snapshot never reorgs and never syncs, so the sync-and-retry loop around every query is gone;
 * what is left is the same tree reads a node serves, bounded by the pinned block.
 */
import { ARCHIVE_HEIGHT, type L1_TO_L2_MSG_TREE_HEIGHT, type NOTE_HASH_TREE_HEIGHT } from '@aztec/constants';
import { BlockNumber, type CheckpointNumber } from '@aztec/foundation/branded-types';
import { Fr } from '@aztec/foundation/curves/bn254';
import { MembershipWitness, type SiblingPath } from '@aztec/foundation/trees';
import type { AztecAddress } from '@aztec/stdlib/aztec-address';
import {
  type BlockHash,
  type BlockParameter,
  type DataInBlock,
  type L2BlockSource,
  inspectBlockParameter,
} from '@aztec/stdlib/block';
import { computePublicDataTreeLeafSlot } from '@aztec/stdlib/hash';
import type { MerkleTreeReadOperations } from '@aztec/stdlib/interfaces/server';
import { InboxLeaf, type L1ToL2MessageSource } from '@aztec/stdlib/messaging';
import {
  MerkleTreeId,
  type NullifierLeafPreimage,
  NullifierMembershipWitness,
  type PublicDataTreeLeafPreimage,
  PublicDataWitness,
} from '@aztec/stdlib/trees';
import type { NativeWorldStateService } from '@aztec/world-state';

import { normalizeBlockParameter } from './block_parameter.js';

export interface SnapshotWorldStateQueriesDeps {
  worldState: NativeWorldStateService;
  blockSource: L2BlockSource;
  l1ToL2MessageSource: L1ToL2MessageSource;
  /** Reads at a reference block above this one are rejected. */
  pinnedBlockNumber: BlockNumber;
}

/** Serves the membership-witness queries against the world state as it stood at a requested block. */
export class SnapshotWorldStateQueries {
  private readonly worldState: NativeWorldStateService;
  private readonly blockSource: L2BlockSource;
  private readonly l1ToL2MessageSource: L1ToL2MessageSource;
  private readonly pinnedBlockNumber: BlockNumber;

  constructor(deps: SnapshotWorldStateQueriesDeps) {
    this.worldState = deps.worldState;
    this.blockSource = deps.blockSource;
    this.l1ToL2MessageSource = deps.l1ToL2MessageSource;
    this.pinnedBlockNumber = deps.pinnedBlockNumber;
  }

  public async findLeavesIndexes(
    referenceBlock: BlockParameter,
    treeId: MerkleTreeId,
    leafValues: Fr[],
  ): Promise<(DataInBlock<bigint> | undefined)[]> {
    const committedDb = await this.getWorldState(referenceBlock);
    const maybeIndices = await committedDb.findLeafIndices(
      treeId,
      leafValues.map(x => x.toBuffer()),
    );
    const definedIndices = maybeIndices.filter(x => x !== undefined);
    const blockNumbers = await committedDb.getBlockNumbersForLeafIndices(treeId, definedIndices);

    const indexToBlockNumber = new Map<bigint, BlockNumber>();
    for (let i = 0; i < definedIndices.length; i++) {
      const blockNumber = blockNumbers[i];
      if (blockNumber === undefined) {
        throw new Error(
          `Block number is undefined for leaf index ${definedIndices[i]} in tree ${MerkleTreeId[treeId]}`,
        );
      }
      indexToBlockNumber.set(definedIndices[i], blockNumber);
    }

    // The archive tree indexes blocks by number, so one read per distinct block recovers every block hash.
    const uniqueBlockNumbers = [...new Set(indexToBlockNumber.values())];
    const blockHashes = await Promise.all(
      uniqueBlockNumbers.map(blockNumber => committedDb.getLeafValue(MerkleTreeId.ARCHIVE, BigInt(blockNumber))),
    );
    const blockNumberToHash = new Map<BlockNumber, BlockHash>();
    for (let i = 0; i < uniqueBlockNumbers.length; i++) {
      const blockHash = blockHashes[i];
      if (blockHash === undefined) {
        throw new Error(`Block hash is undefined for block number ${uniqueBlockNumbers[i]}`);
      }
      blockNumberToHash.set(uniqueBlockNumbers[i], blockHash);
    }

    return maybeIndices.map(index => {
      if (index === undefined) {
        return undefined;
      }
      const blockNumber = indexToBlockNumber.get(index);
      if (blockNumber === undefined) {
        throw new Error(`Block number not found for leaf index ${index} in tree ${MerkleTreeId[treeId]}`);
      }
      const l2BlockHash = blockNumberToHash.get(blockNumber);
      if (l2BlockHash === undefined) {
        throw new Error(`Block hash not found for block number ${blockNumber}`);
      }
      return { l2BlockNumber: blockNumber, l2BlockHash, data: index };
    });
  }

  public async getBlockHashMembershipWitness(
    referenceBlock: BlockParameter,
    blockHash: BlockHash,
  ): Promise<MembershipWitness<typeof ARCHIVE_HEIGHT> | undefined> {
    // The circuit checks the proof against `anchor_block_header.last_archive.root`, which is the archive tree as of
    // the block before the anchor. So the witness has to come from the world state at that earlier block.
    const referenceBlockNumber = await this.#resolveArchiveReference(referenceBlock);
    if (referenceBlockNumber === BlockNumber.ZERO) {
      // Block 0 has an empty archive, so no membership witness can exist.
      return undefined;
    }
    const archiveBlock = BlockNumber(referenceBlockNumber - 1);
    this.#assertWithinPin(archiveBlock);
    const committedDb = await this.getWorldState(archiveBlock);
    const [pathAndIndex] = await committedDb.findSiblingPaths<MerkleTreeId.ARCHIVE>(MerkleTreeId.ARCHIVE, [blockHash]);
    return pathAndIndex === undefined
      ? undefined
      : MembershipWitness.fromSiblingPath(pathAndIndex.index, pathAndIndex.path);
  }

  public async getNoteHashMembershipWitness(
    referenceBlock: BlockParameter,
    noteHash: Fr,
  ): Promise<MembershipWitness<typeof NOTE_HASH_TREE_HEIGHT> | undefined> {
    const committedDb = await this.getWorldState(referenceBlock);
    const [pathAndIndex] = await committedDb.findSiblingPaths<MerkleTreeId.NOTE_HASH_TREE>(
      MerkleTreeId.NOTE_HASH_TREE,
      [noteHash],
    );
    return pathAndIndex === undefined
      ? undefined
      : MembershipWitness.fromSiblingPath(pathAndIndex.index, pathAndIndex.path);
  }

  public async getL1ToL2MessageMembershipWitness(
    referenceBlock: BlockParameter,
    l1ToL2Message: Fr,
  ): Promise<[bigint, SiblingPath<typeof L1_TO_L2_MSG_TREE_HEIGHT>] | undefined> {
    const db = await this.getWorldState(referenceBlock);
    const [witness] = await db.findSiblingPaths(MerkleTreeId.L1_TO_L2_MESSAGE_TREE, [l1ToL2Message]);
    return witness && [witness.index, witness.path];
  }

  public async getL1ToL2MessageCheckpoint(l1ToL2Message: Fr): Promise<CheckpointNumber | undefined> {
    const messageIndex = await this.l1ToL2MessageSource.getL1ToL2MessageIndex(l1ToL2Message);
    return messageIndex !== undefined ? InboxLeaf.checkpointNumberFromIndex(messageIndex) : undefined;
  }

  async getNullifierMembershipWitness(
    referenceBlock: BlockParameter,
    nullifier: Fr,
  ): Promise<NullifierMembershipWitness | undefined> {
    const state = await this.getWorldState(referenceBlock);
    const [match] = await state.findSiblingPaths(MerkleTreeId.NULLIFIER_TREE, [nullifier.toBuffer()]);
    if (!match) {
      return undefined;
    }
    const leaf = await state.getLeafPreimage(MerkleTreeId.NULLIFIER_TREE, match.index);
    return leaf && new NullifierMembershipWitness(match.index, leaf as NullifierLeafPreimage, match.path);
  }

  async getPublicStorageAt(referenceBlock: BlockParameter, contract: AztecAddress, slot: Fr): Promise<Fr> {
    const leafSlot = await computePublicDataTreeLeafSlot(contract, slot);
    const witness = await this.getPublicDataWitness(referenceBlock, leafSlot);
    return witness?.leafPreimage.leaf.slot.equals(leafSlot) ? witness.leafPreimage.leaf.value : Fr.ZERO;
  }

  public async getLowNullifierMembershipWitness(
    referenceBlock: BlockParameter,
    nullifier: Fr,
  ): Promise<NullifierMembershipWitness | undefined> {
    const committedDb = await this.getWorldState(referenceBlock);
    const findResult = await committedDb.getPreviousValueIndex(MerkleTreeId.NULLIFIER_TREE, nullifier.toBigInt());
    if (!findResult) {
      return undefined;
    }
    const { index, alreadyPresent } = findResult;
    if (alreadyPresent) {
      throw new Error(
        `Cannot prove nullifier non-inclusion: nullifier ${nullifier.toBigInt()} already exists in the tree`,
      );
    }
    const preimageData = (await committedDb.getLeafPreimage(MerkleTreeId.NULLIFIER_TREE, index))!;
    const siblingPath = await committedDb.getSiblingPath(MerkleTreeId.NULLIFIER_TREE, BigInt(index));
    return new NullifierMembershipWitness(BigInt(index), preimageData as NullifierLeafPreimage, siblingPath);
  }

  public async getPublicDataWitness(
    referenceBlock: BlockParameter,
    leafSlot: Fr,
  ): Promise<PublicDataWitness | undefined> {
    const committedDb = await this.getWorldState(referenceBlock);
    const lowLeafResult = await committedDb.getPreviousValueIndex(MerkleTreeId.PUBLIC_DATA_TREE, leafSlot.toBigInt());
    if (!lowLeafResult) {
      return undefined;
    }
    const preimage = (await committedDb.getLeafPreimage(
      MerkleTreeId.PUBLIC_DATA_TREE,
      lowLeafResult.index,
    )) as PublicDataTreeLeafPreimage;
    const path = await committedDb.getSiblingPath(MerkleTreeId.PUBLIC_DATA_TREE, lowLeafResult.index);
    return new PublicDataWitness(lowLeafResult.index, preimage, path);
  }

  /**
   * Returns a read handle on the world state as it stood at `block`. Every variant is resolved to a concrete
   * (block number, block hash) pair, which the snapshot's synchronizer checks against the archive tree before it
   * hands back the view.
   */
  public async getWorldState(block: BlockParameter): Promise<MerkleTreeReadOperations> {
    const query = normalizeBlockParameter(block);
    if ('number' in query) {
      this.#assertWithinPin(query.number);
    }
    const blockData = await this.blockSource.getBlockData(query);
    if (blockData === undefined) {
      throw new Error(`Block ${inspectBlockParameter(query)} is not in the snapshot`);
    }
    // The view is not checked against the block hash here, as it is on a live node where a reorg would invalidate it.
    // A snapshot does't reorg. And opening the snapshot already checked every block as the trees are built.
    return this.worldState.getSnapshot(blockData.header.getBlockNumber());
  }

  /**
   * Resolves the anchor of an archive witness to a block number. A numeric anchor is taken as given rather than
   * looked up: the refund flows anchor on the block after a checkpoint's last one, which is one past the frozen tip
   * and has no block of its own. Only the archive tree it points at has to be within the snapshot.
   */
  async #resolveArchiveReference(block: BlockParameter): Promise<BlockNumber> {
    const query = normalizeBlockParameter(block);
    if ('number' in query) {
      return query.number;
    }
    const blockNumber = await this.blockSource.getBlockNumber(query);
    if (blockNumber === undefined) {
      throw new Error(`Block ${inspectBlockParameter(query)} is not in the snapshot`);
    }
    return blockNumber;
  }

  #assertWithinPin(blockNumber: BlockNumber): void {
    if (blockNumber > this.pinnedBlockNumber) {
      throw new Error(`Block ${blockNumber} is above the snapshot's pinned block ${this.pinnedBlockNumber}`);
    }
  }
}
