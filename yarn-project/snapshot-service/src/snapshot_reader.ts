import type { ARCHIVE_HEIGHT, L1_TO_L2_MSG_TREE_HEIGHT, NOTE_HASH_TREE_HEIGHT } from '@aztec-labs/constants';
import type { L1ContractAddresses } from '@aztec-labs/ethereum/l1-contract-addresses';
import { BlockNumber, CheckpointNumber, type EpochNumber } from '@aztec-labs/foundation/branded-types';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { type Logger, createLogger } from '@aztec-labs/foundation/log';
import type { MembershipWitness, SiblingPath } from '@aztec-labs/foundation/trees';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import {
  type ArchiveBlockParameter,
  type BlockData,
  BlockHash,
  type BlockParameter,
  type CheckpointsQuery,
  type DataInBlock,
  type L2Block,
  type L2BlockTag,
  type L2Tips,
  inspectBlockParameter,
} from '@aztec-labs/stdlib/block';
import type { CheckpointData } from '@aztec-labs/stdlib/checkpoint';
import type { ContractClassPublic, ContractInstanceWithAddress, NodeInfo } from '@aztec-labs/stdlib/contract';
import { getEpochAtSlot } from '@aztec-labs/stdlib/epoch-helpers';
import type { GasFees } from '@aztec-labs/stdlib/gas';
import {
  type BlockIncludeOptions,
  type BlockResponse,
  type BlocksIncludeOptions,
  l1PublishInfoFromL1PublishedData,
} from '@aztec-labs/stdlib/interfaces/client';
import type { LogResult, PrivateLogsQuery, PublicLogsQuery } from '@aztec-labs/stdlib/logs';
import type { L2ToL1MembershipWitness } from '@aztec-labs/stdlib/messaging';
import type { MerkleTreeId, NullifierMembershipWitness, PublicDataWitness } from '@aztec-labs/stdlib/trees';
import {
  DroppedTxReceipt,
  type GetTxReceiptOptions,
  type IndexedTxEffect,
  MinedTxReceipt,
  type MinedTxStatus,
  type TxHash,
  type TxReceipt,
  TxStatus,
} from '@aztec-labs/stdlib/tx';
import { type NativeWorldStateService, WORLD_STATE_DB_VERSION } from '@aztec-labs/world-state';

import { normalizeBlockParameter, readBlockAt } from './block_parameter.js';
import { SnapshotDataSource } from './snapshot_data_source.js';
import { type SnapshotDatabase, openSnapshotDatabase } from './snapshot_database.js';
import type { SnapshotMeta } from './snapshot_meta.js';
import type { SnapshotService } from './snapshot_service.js';
import { buildWorldState, deleteWorldStateTrees, openWorldStateTrees } from './snapshot_world_state.js';
import { SnapshotWorldStateQueries } from './snapshot_world_state_queries.js';

export interface SnapshotReaderOptions {
  /** Root of a captured snapshot: the archiver stores and the world-state trees live under it. */
  dataDir: string;
  /** LMDB map size per store, in KB. */
  mapSizeKb?: number;
  logger?: Logger;
}

/**
 * Answers the {@link SnapshotService} reads from a captured snapshot, with no node behind it.
 *
 * Block, checkpoint, tx-effect and log reads come from the archiver stores through {@link SnapshotDataSource}.
 * Membership witnesses come from the world-state trees through the same query module a node serves them with. The
 * one read that needs data from outside the L2 chain is `getL2ToL1MembershipWitness`, which is proved against an L1
 * Outbox root: it is served for the epochs whose roots the capture recorded.
 */
export class SnapshotReader implements SnapshotService {
  private cachedTips?: Promise<L2Tips>;

  private constructor(
    private readonly database: SnapshotDatabase,
    private readonly worldState: NativeWorldStateService,
    private readonly dataSource: SnapshotDataSource,
    private readonly queries: SnapshotWorldStateQueries,
    private readonly meta: SnapshotMeta,
  ) {}

  /**
   * Opens a snapshot for reading, building the world-state trees from the captured blocks when they are missing or
   * behind. Every block is checked against its own header as the trees are built, so a snapshot that opens is one
   * whose witnesses verify.
   */
  static async open(options: SnapshotReaderOptions): Promise<SnapshotReader> {
    const logger = options.logger ?? createLogger('snapshot-service:reader');
    const database = await openSnapshotDatabase({ dataDir: options.dataDir, mapSizeKb: options.mapSizeKb });
    let worldState: NativeWorldStateService | undefined;
    try {
      const meta = await database.meta.require();
      if (meta.worldStateDbVersion !== WORLD_STATE_DB_VERSION) {
        logger.warn(
          `Snapshot world state was written under schema version ${meta.worldStateDbVersion} and this build reads ` +
            `${WORLD_STATE_DB_VERSION}. Deleting the trees and building them again from the captured blocks.`,
        );
        await deleteWorldStateTrees(options.dataDir);
      }
      // The trees are opened before they are grown, because the genesis header the data source answers block-0
      // queries with is the header the trees themselves build from the captured genesis state.
      worldState = await openWorldStateTrees({ dataDir: options.dataDir, meta, mapSizeKb: options.mapSizeKb });
      const dataSource = new SnapshotDataSource(database.stores, meta, database.meta, worldState.getInitialHeader());
      await buildWorldState(worldState, dataSource, meta, logger);
      if (meta.worldStateDbVersion !== WORLD_STATE_DB_VERSION) {
        // Stamped only once the trees stand again, so a run that stopped part way rebuilds rather than trusts them.
        meta.worldStateDbVersion = WORLD_STATE_DB_VERSION;
        await database.meta.set(meta);
      }

      const queries = new SnapshotWorldStateQueries({
        worldState,
        blockSource: dataSource,
        l1ToL2MessageSource: dataSource,
        pinnedBlockNumber: meta.pinnedBlockNumber,
      });
      return new SnapshotReader(database, worldState, dataSource, queries, meta);
    } catch (err) {
      await worldState?.close();
      await database.close();
      throw err;
    }
  }

  /** The captured meta, for callers that report on the artifact rather than read the chain. */
  getMeta(): SnapshotMeta {
    return this.meta;
  }

  /** The trees behind the witness reads, for callers that inspect how far the artifact was built. */
  getWorldState(): NativeWorldStateService {
    return this.worldState;
  }

  async close(): Promise<void> {
    await this.worldState.close();
    await this.database.close();
  }

  // ---------------------------------------------------------------- chain data

  /**
   * The captured node info, less the ENR. That record is the P2P identity of the node the capture read, which after a
   * freeze is a node nobody can reach; advertising it would send a client looking for a peer that is gone. The node
   * version stays, because it says which release wrote the artifact.
   */
  getNodeInfo(): Promise<NodeInfo> {
    return Promise.resolve({ ...this.meta.nodeInfo, enr: undefined });
  }

  getL1ContractAddresses(): Promise<L1ContractAddresses> {
    return Promise.resolve(this.meta.nodeInfo.l1ContractAddresses);
  }

  /** Frozen fee defaults for local wallet simulation. A snapshot cannot accept transactions. */
  async getCurrentMinFees(): Promise<GasFees> {
    const block = await this.getBlockData(this.meta.pinnedBlockNumber);
    return block!.header.globalVariables.gasFees;
  }

  getChainTips(): Promise<L2Tips> {
    return this.tips();
  }

  getContractClass(id: Fr): Promise<ContractClassPublic | undefined> {
    this.requireContractData();
    return this.database.stores.contractClasses.getContractClass(id);
  }

  async getContract(
    address: AztecAddress,
    referenceBlock: BlockParameter = 'latest',
  ): Promise<ContractInstanceWithAddress | undefined> {
    this.requireContractData();
    await this.queries.getWorldState(referenceBlock);
    const block = await this.getBlockData(referenceBlock);
    return this.database.stores.contractInstances.getContractInstance(address, block!.header.globalVariables.timestamp);
  }

  getPublicStorageAt(referenceBlock: BlockParameter, contract: AztecAddress, slot: Fr): Promise<Fr> {
    return this.queries.getPublicStorageAt(referenceBlock, contract, slot);
  }

  getNullifierMembershipWitness(
    referenceBlock: BlockParameter,
    nullifier: Fr,
  ): Promise<NullifierMembershipWitness | undefined> {
    return this.queries.getNullifierMembershipWitness(referenceBlock, nullifier);
  }

  async getPublicLogsByTags(query: PublicLogsQuery): Promise<LogResult[][]> {
    return await this.dataSource.getPublicLogsByTags(await this.resolveReferenceBlock(query));
  }

  async getBlockNumber(tip?: L2BlockTag): Promise<BlockNumber> {
    if (tip === undefined || tip === 'proposed') {
      return this.dataSource.getBlockNumber();
    }
    return (await this.dataSource.getBlockNumber({ tag: tip })) ?? BlockNumber.ZERO;
  }

  async getBlock<Opts extends BlockIncludeOptions = Record<string, never>>(
    param: BlockParameter,
    options?: Opts,
  ): Promise<BlockResponse<Opts> | undefined> {
    const query = normalizeBlockParameter(param);
    if (options?.includeTransactions) {
      const block = await readBlockAt(query, q => this.dataSource.getBlock(q));
      return block && ((await this.blockResponse(block, options)) as BlockResponse<Opts>);
    }
    const data = await readBlockAt(query, q => this.dataSource.getBlockData(q));
    return data && ((await this.blockResponse(data, options)) as BlockResponse<Opts>);
  }

  async getBlocks<Opts extends BlocksIncludeOptions = Record<string, never>>(
    from: BlockNumber,
    limit: number,
    options?: Opts,
  ): Promise<BlockResponse<Opts>[]> {
    const query = { from, limit, onlyCheckpointed: !!options?.onlyCheckpointed };
    const blocks = options?.includeTransactions
      ? await this.dataSource.getBlocks(query)
      : await this.dataSource.getBlocksData(query);
    // Blocks of one checkpoint share its L1 publish info and attestations, so the checkpoint is read once per
    // checkpoint rather than once per block, as the node's own block provider does.
    const contexts = await this.checkpointContexts(blocks, options);
    return Promise.all(blocks.map(block => this.blockResponse(block, options, contexts))) as Promise<
      BlockResponse<Opts>[]
    >;
  }

  getBlockData(param: BlockParameter): Promise<BlockData | undefined> {
    return readBlockAt(normalizeBlockParameter(param), q => this.dataSource.getBlockData(q));
  }

  getCheckpointsData(query: CheckpointsQuery): Promise<CheckpointData[]> {
    return this.dataSource.getCheckpointsData(query);
  }

  getTxEffect(txHash: TxHash): Promise<IndexedTxEffect | undefined> {
    return this.dataSource.getTxEffect(txHash);
  }

  /**
   * Builds the receipt of a captured tx from its effect and the captured tips.
   *
   * A tx the snapshot never saw is reported dropped, which is what a node reports for a hash it does not know: the
   * snapshot has no mempool, so it can never call a tx pending.
   */
  async getTxReceipt<Opts extends GetTxReceiptOptions = Record<string, never>>(
    txHash: TxHash,
    options?: Opts,
  ): Promise<TxReceipt<Opts>> {
    const indexed = await this.dataSource.getTxEffect(txHash);
    if (!indexed) {
      return new DroppedTxReceipt(txHash, 'Tx is not in the snapshot') as TxReceipt<Opts>;
    }
    return new MinedTxReceipt(
      indexed.data.txHash,
      this.minedStatusOf(indexed.l2BlockNumber, await this.tips()),
      MinedTxReceipt.executionResultFromRevertCode(indexed.data.revertCode),
      indexed.data.transactionFee.toBigInt(),
      indexed.l2BlockHash,
      indexed.l2BlockNumber,
      indexed.slotNumber,
      indexed.txIndexInBlock,
      getEpochAtSlot(indexed.slotNumber, this.meta.l1Constants),
      (options?.includeTxEffect ? indexed.data : undefined) as never,
    ) as TxReceipt<Opts>;
  }

  async getPrivateLogsByTags(query: PrivateLogsQuery): Promise<LogResult[][]> {
    return await this.dataSource.getPrivateLogsByTags(await this.resolveReferenceBlock(query));
  }

  // ---------------------------------------------------------------- world state

  getBlockHashMembershipWitness(
    referenceBlock: BlockParameter,
    blockHash: BlockHash,
  ): Promise<MembershipWitness<typeof ARCHIVE_HEIGHT> | undefined> {
    return this.queries.getBlockHashMembershipWitness(referenceBlock, blockHash);
  }

  getBlockHashMembershipWitnessAtArchive(
    reference: ArchiveBlockParameter,
    blockHash: BlockHash,
  ): Promise<MembershipWitness<typeof ARCHIVE_HEIGHT> | undefined> {
    return this.queries.getBlockHashMembershipWitnessAtArchive(reference, blockHash);
  }

  getNoteHashMembershipWitness(
    referenceBlock: BlockParameter,
    noteHash: Fr,
  ): Promise<MembershipWitness<typeof NOTE_HASH_TREE_HEIGHT> | undefined> {
    return this.queries.getNoteHashMembershipWitness(referenceBlock, noteHash);
  }

  getLowNullifierMembershipWitness(
    referenceBlock: BlockParameter,
    nullifier: Fr,
  ): Promise<NullifierMembershipWitness | undefined> {
    return this.queries.getLowNullifierMembershipWitness(referenceBlock, nullifier);
  }

  getPublicDataWitness(referenceBlock: BlockParameter, leafSlot: Fr): Promise<PublicDataWitness | undefined> {
    return this.queries.getPublicDataWitness(referenceBlock, leafSlot);
  }

  getL1ToL2MessageMembershipWitness(
    referenceBlock: BlockParameter,
    l1ToL2Message: Fr,
  ): Promise<[bigint, SiblingPath<typeof L1_TO_L2_MSG_TREE_HEIGHT>] | undefined> {
    return this.queries.getL1ToL2MessageMembershipWitness(referenceBlock, l1ToL2Message);
  }

  getL1ToL2MessageIndex(l1ToL2Message: Fr): Promise<bigint | undefined> {
    return this.queries.getL1ToL2MessageIndex(l1ToL2Message);
  }

  findLeavesIndexes(
    referenceBlock: BlockParameter,
    treeId: MerkleTreeId,
    leafValues: Fr[],
  ): Promise<(DataInBlock<bigint> | undefined)[]> {
    return this.queries.findLeavesIndexes(referenceBlock, treeId, leafValues);
  }

  // ---------------------------------------------------------------- L2 to L1 messaging

  getL2ToL1Messages(epoch: EpochNumber): Promise<Fr[][][][]> {
    return this.dataSource.getL2ToL1Messages(epoch);
  }

  getL2ToL1MembershipWitness(
    txHash: TxHash,
    message: Fr,
    messageIndexInTx?: number,
  ): Promise<L2ToL1MembershipWitness | undefined> {
    return this.dataSource.getL2ToL1MembershipWitness(txHash, message, messageIndexInTx);
  }

  // ---------------------------------------------------------------- internals

  /** Reduces the query's anchor to the bare block hash the logs source checks against, as a node does. */
  private async resolveReferenceBlock<Q extends { referenceBlock?: PrivateLogsQuery['referenceBlock'] }>(
    query: Q,
  ): Promise<Omit<Q, 'referenceBlock'> & { referenceBlock?: BlockHash }> {
    const { referenceBlock, ...rest } = query;
    if (referenceBlock === undefined || BlockHash.isBlockHash(referenceBlock)) {
      return { ...rest, referenceBlock };
    }
    const anchor = await this.dataSource.getBlockData({ hash: referenceBlock.hash });
    if (anchor === undefined || anchor.header.getBlockNumber() !== referenceBlock.number) {
      throw new Error(`Reference block ${inspectBlockParameter(referenceBlock)} is not in the snapshot`);
    }
    return { ...rest, referenceBlock: anchor.blockHash };
  }

  private requireContractData(): void {
    if (!this.meta.contractDataCaptured) {
      throw new Error('This snapshot lacks contract indexes. Capture into an empty directory for wallet recovery.');
    }
  }

  /**
   * Projects a block into the response shape the node's API returns, filling in the optional fields the caller
   * asked for. A block carries its body; block metadata alone cannot, so `includeTransactions` decides which of the
   * two the caller is given.
   */
  private async blockResponse(
    block: L2Block | BlockData,
    options?: BlockIncludeOptions,
    contexts?: Map<number, CheckpointData | undefined>,
  ): Promise<BlockResponse> {
    const isFullBlock = (candidate: L2Block | BlockData): candidate is L2Block => 'body' in candidate;
    const response: BlockResponse = {
      header: block.header,
      archive: block.archive,
      hash: isFullBlock(block) ? await block.hash() : block.blockHash,
      checkpointNumber: block.checkpointNumber,
      indexWithinCheckpoint: block.indexWithinCheckpoint,
      number: block.header.getBlockNumber(),
    };
    if (options?.includeTransactions && isFullBlock(block)) {
      response.body = block.body;
    }
    if (options?.includeL1PublishInfo || options?.includeAttestations) {
      const checkpoint = contexts
        ? contexts.get(Number(block.checkpointNumber))
        : await this.dataSource.getCheckpointData({ number: block.checkpointNumber });
      if (options.includeL1PublishInfo) {
        response.l1 = l1PublishInfoFromL1PublishedData(checkpoint?.l1);
      }
      if (options.includeAttestations) {
        response.attestations = checkpoint?.attestations ?? [];
      }
    }
    return response;
  }

  /** The checkpoint of every distinct checkpoint number among the blocks, read once each, or nothing when unwanted. */
  private async checkpointContexts(
    blocks: (L2Block | BlockData)[],
    options?: BlocksIncludeOptions,
  ): Promise<Map<number, CheckpointData | undefined>> {
    if (!options?.includeL1PublishInfo && !options?.includeAttestations) {
      return new Map();
    }
    const numbers = [...new Set(blocks.map(block => Number(block.checkpointNumber)))];
    const checkpoints = await Promise.all(
      numbers.map(number =>
        this.dataSource.getCheckpointData({ number: CheckpointNumber(number) }).then(data => [number, data] as const),
      ),
    );
    return new Map(checkpoints);
  }

  /**
   * The captured chain tips, read once. They are four lookups over the block store and a snapshot never moves, so
   * every receipt after the first is answered from memory.
   */
  private tips(): Promise<L2Tips> {
    return (this.cachedTips ??= this.dataSource.getL2Tips());
  }

  private minedStatusOf(blockNumber: BlockNumber, tips: L2Tips): MinedTxStatus {
    if (blockNumber <= tips.finalized.block.number) {
      return TxStatus.FINALIZED;
    }
    if (blockNumber <= tips.proven.block.number) {
      return TxStatus.PROVEN;
    }
    return blockNumber <= tips.checkpointed.block.number ? TxStatus.CHECKPOINTED : TxStatus.PROPOSED;
  }
}
