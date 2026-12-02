/**
 * Vendored from `@aztec-labs/aztec-node@6.1.0` (`src/modules/node_world_state_queries.ts`), which is
 * not in that package's exports map — and depending on `@aztec-labs/aztec-node` would pull a p2p stack and a prover
 * into a package that only reads a database. A snapshot never reorgs and never syncs, so the sync-and-retry loop and
 * the unseen-block hold-off around every query are gone; what is left is the same tree reads a node serves, bounded
 * by the pinned block. The node reads that no recovery flow uses are left out, and the L2-to-L1 reads come from the
 * snapshot data source.
 */
import { ARCHIVE_HEIGHT, type L1_TO_L2_MSG_TREE_HEIGHT, type NOTE_HASH_TREE_HEIGHT } from '@aztec-labs/constants';
import { BlockNumber } from '@aztec-labs/foundation/branded-types';
import { compactArray } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { MembershipWitness, type SiblingPath } from '@aztec-labs/foundation/trees';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import {
  type AnchoredBlockParameter,
  type ArchiveBlockParameter,
  type BlockData,
  type BlockHash,
  type BlockParameter,
  type DataInBlock,
  type L2BlockSource,
  type NormalizedBlockParameter,
  inspectBlockParameter,
} from '@aztec-labs/stdlib/block';
import { computePublicDataTreeLeafSlot } from '@aztec-labs/stdlib/hash';
import type { MerkleTreeReadOperations } from '@aztec-labs/stdlib/interfaces/server';
import type { L1ToL2MessageSource } from '@aztec-labs/stdlib/messaging';
import {
  MerkleTreeId,
  type NullifierLeafPreimage,
  NullifierMembershipWitness,
  type PublicDataTreeLeafPreimage,
  PublicDataWitness,
} from '@aztec-labs/stdlib/trees';
import type { NativeWorldStateService } from '@aztec-labs/world-state';

import { normalizeBlockParameter, readBlockAt } from './block_parameter.js';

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
    const definedIndices = compactArray(maybeIndices);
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

  /**
   * Returns a witness for `blockHash` against the reference block header's `lastArchive.root`, the archive before the
   * reference block was appended. That is the root a circuit anchored on the header checks archive membership against,
   * and world state holds it as the snapshot at the block before the reference.
   *
   * The reference block must be in the snapshot, as it must be on a node. To prove membership in the archive of the
   * pinned tip, use {@link getBlockHashMembershipWitnessAtArchive} with that archive root.
   */
  public async getBlockHashMembershipWitness(
    referenceBlock: BlockParameter,
    blockHash: BlockHash,
  ): Promise<MembershipWitness<typeof ARCHIVE_HEIGHT> | undefined> {
    const { header } = await this.#resolveBlockData(normalizeBlockParameter(referenceBlock));
    const referenceBlockNumber = header.getBlockNumber();
    if (referenceBlockNumber === BlockNumber.ZERO) {
      // The initial header commits to an empty archive, so no block hash can be a member of it.
      if (header.lastArchive.nextAvailableLeafIndex !== 0) {
        throw new Error(`Initial block header commits to a non-empty archive ${header.lastArchive.root.toString()}`);
      }
      return undefined;
    }
    const committedDb = await this.getWorldState(BlockNumber(referenceBlockNumber - 1));
    return await this.#getArchiveMembershipWitness(committedDb, header.lastArchive.root, blockHash);
  }

  /** Returns a witness for `blockHash` against exactly the archive root `reference.archive`. */
  public async getBlockHashMembershipWitnessAtArchive(
    reference: ArchiveBlockParameter,
    blockHash: BlockHash,
  ): Promise<MembershipWitness<typeof ARCHIVE_HEIGHT> | undefined> {
    // Rebuilt rather than forwarded: an in-process caller could hand over an object carrying another selector as well,
    // which would take precedence over the archive when the block is resolved.
    const committedDb = await this.getWorldState({ archive: reference.archive });
    return await this.#getArchiveMembershipWitness(committedDb, reference.archive, blockHash);
  }

  /**
   * Looks `blockHash` up in the archive tree of `db`, once the tree is established to have exactly `expectedRoot`. A
   * witness is only useful against the root it will be verified with, so a snapshot holding any other archive is an
   * error rather than a reason to report the block hash as absent.
   */
  async #getArchiveMembershipWitness(
    db: MerkleTreeReadOperations,
    expectedRoot: Fr,
    blockHash: BlockHash,
  ): Promise<MembershipWitness<typeof ARCHIVE_HEIGHT> | undefined> {
    const actualRoot = Fr.fromBuffer((await db.getTreeInfo(MerkleTreeId.ARCHIVE)).root);
    if (!actualRoot.equals(expectedRoot)) {
      throw new Error(
        `Archive ${expectedRoot.toString()} is not available: the snapshot holds archive ${actualRoot.toString()} at the block that should have it.`,
      );
    }
    const [pathAndIndex] = await db.findSiblingPaths<MerkleTreeId.ARCHIVE>(MerkleTreeId.ARCHIVE, [blockHash]);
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

  public getL1ToL2MessageIndex(l1ToL2Message: Fr): Promise<bigint | undefined> {
    return this.l1ToL2MessageSource.getL1ToL2MessageIndex(l1ToL2Message);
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
   * hands back the view. An archive root resolves through the block store's index of post-block archive roots.
   */
  public async getWorldState(block: BlockParameter): Promise<MerkleTreeReadOperations> {
    const blockData = await this.#resolveBlockData(normalizeBlockParameter(block));
    // The view is not checked against the block hash here, as it is on a live node where a reorg would invalidate it.
    // A snapshot doesn't reorg. And opening the snapshot already checked every block as the trees are built.
    return this.worldState.getSnapshot(blockData.header.getBlockNumber());
  }

  /** Resolves any {@link BlockParameter} variant to the metadata of a block in the snapshot, or throws. */
  async #resolveBlockData(query: NormalizedBlockParameter | AnchoredBlockParameter): Promise<BlockData> {
    if ('number' in query) {
      this.#assertWithinPin(query.number);
    }
    const blockData = await readBlockAt(query, q => this.blockSource.getBlockData(q));
    if (blockData === undefined) {
      throw new Error(`Block ${inspectBlockParameter(query)} is not in the snapshot`);
    }
    this.#assertWithinPin(blockData.header.getBlockNumber());
    return blockData;
  }

  #assertWithinPin(blockNumber: BlockNumber): void {
    if (blockNumber > this.pinnedBlockNumber) {
      throw new Error(`Block ${blockNumber} is above the snapshot's pinned block ${this.pinnedBlockNumber}`);
    }
  }
}
