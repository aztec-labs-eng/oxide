import { ArchiverDataSourceBase, type ArchiverDataStores } from '@aztec-labs/archiver';
import type { BlockNumber, EpochNumber, SlotNumber } from '@aztec-labs/foundation/branded-types';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { L1SyncPoint, L2Frontier, L2Tips } from '@aztec-labs/stdlib/block';
import { type L1RollupConstants, getEpochAtSlot } from '@aztec-labs/stdlib/epoch-helpers';
import { type L2ToL1MembershipWitness, computeL2ToL1MembershipWitness } from '@aztec-labs/stdlib/messaging';
import type { BlockHeader, TxEffectMembershipWitness, TxHash } from '@aztec-labs/stdlib/tx';

import type { SnapshotMeta, SnapshotMetaStore } from './snapshot_meta.js';

/**
 * Serves the archiver's read side from the captured stores, with no L1 and no sync behind it.
 *
 * `ArchiverDataSourceBase` answers every block, checkpoint, tx-effect, log and L1-to-L2 message read from the stores
 * on its own. What is left are the answers a live archiver reads off L1: the rollup addresses and constants, the
 * genesis values, the chain tips, and the L2-to-L1 witnesses. Those come from the captured meta, and the tips from
 * the stores.
 */
export class SnapshotDataSource extends ArchiverDataSourceBase {
  /** The messages of each epoch that holds a checkpoint. A snapshot does not change, so an entry stays correct. */
  private readonly l2ToL1MessagesByEpoch = new Map<EpochNumber, Promise<Fr[][][][]>>();

  constructor(
    stores: ArchiverDataStores,
    private readonly meta: SnapshotMeta,
    private readonly metaStore: SnapshotMetaStore,
    initialHeader: BlockHeader,
  ) {
    super(stores, meta.l1Constants, initialHeader, meta.genesisBlockHash, meta.genesisArchiveRoot);
  }

  getRollupAddress(): Promise<EthAddress> {
    return Promise.resolve(this.meta.nodeInfo.l1ContractAddresses.rollupAddress);
  }

  getRegistryAddress(): Promise<EthAddress> {
    return Promise.resolve(this.meta.nodeInfo.l1ContractAddresses.registryAddress);
  }

  getL1Constants(): Promise<L1RollupConstants> {
    return Promise.resolve(this.meta.l1Constants);
  }

  getGenesisValues(): Promise<{ genesisArchiveRoot: Fr }> {
    return Promise.resolve({ genesisArchiveRoot: this.meta.genesisArchiveRoot });
  }

  /** Read from the stores, so no tip can point above the pinned block. */
  async getL2Tips(): Promise<L2Tips> {
    return (await this.getL2Frontier()).tips;
  }

  /** Read from the stores. A snapshot does not sync from L1, so the frontier has no L1 sync point. */
  async getL2Frontier(): Promise<L2Frontier> {
    return { ...(await this.stores.blocks.getL2Frontier(this.meta.genesisBlockHash)), l1SyncPoint: undefined };
  }

  /**
   * Builds the witness for an L2-to-L1 message against the L1 Outbox roots the capture recorded for the tx's epoch.
   *
   * Mirrors the archiver's outbox resolver, except that the roots come from the meta instead of a live L1 read.
   */
  async getL2ToL1MembershipWitness(
    txHash: TxHash,
    message: Fr,
    messageIndexInTx?: number,
  ): Promise<L2ToL1MembershipWitness | undefined> {
    const indexed = await this.getTxEffect(txHash);
    if (!indexed) {
      return undefined;
    }
    const epochNumber = getEpochAtSlot(indexed.slotNumber, this.meta.l1Constants);
    const roots = await this.metaStore.getOutboxRoots(epochNumber);
    if (!roots) {
      // This is a deliberate deviation from node behavior: if the snapshot has never captured the roots for an epoch,
      // this throws an error, whereas the node returns undefined. For the node, undefined means "not synced yet, try
      // again later." However, a snapshot can never sync past the pinned block, so returning undefined here would cause
      // a caller to retry forever.
      throw new Error(
        `Snapshot holds no L1 Outbox roots for epoch ${epochNumber}; an L2-to-L1 witness cannot be built.`,
      );
    }
    const receipt = {
      txHash,
      epochNumber,
      blockNumber: indexed.l2BlockNumber,
      txIndexInBlock: indexed.txIndexInBlock,
    };
    return computeL2ToL1MembershipWitness(
      {
        getL2ToL1Messages: (epoch: EpochNumber) => this.getL2ToL1Messages(epoch),
        getBlock: ((param: BlockNumber) => this.getBlock({ number: param })) as Parameters<
          typeof computeL2ToL1MembershipWitness
        >[0]['getBlock'],
        getCheckpointsData: (query: { epoch: EpochNumber }) => this.getCheckpointsData(query),
        getTxReceipt: (() => {
          throw new Error('The witness is always built from a resolved receipt; getTxReceipt must not be called');
        }) as Parameters<typeof computeL2ToL1MembershipWitness>[0]['getTxReceipt'],
      },
      roots,
      message,
      receipt,
      messageIndexInTx,
    );
  }

  /**
   * The L2-to-L1 messages of an epoch as checkpoints, blocks, txs, messages: the shape the outbox tree is built from.
   *
   * The block bodies of an epoch are read once, and every later or concurrent request for the epoch shares the result.
   */
  getL2ToL1Messages(epoch: EpochNumber): Promise<Fr[][][][]> {
    let messages = this.l2ToL1MessagesByEpoch.get(epoch);
    if (!messages) {
      messages = this.readL2ToL1Messages(epoch);
      this.l2ToL1MessagesByEpoch.set(epoch, messages);
      // A caller can name any epoch number, so only an epoch that holds a checkpoint keeps its entry.
      const forget = () => this.l2ToL1MessagesByEpoch.delete(epoch);
      void messages.then(loaded => loaded.length === 0 && forget(), forget);
    }
    return messages;
  }

  private async readL2ToL1Messages(epoch: EpochNumber): Promise<Fr[][][][]> {
    const checkpoints = await this.getCheckpointsData({ epoch });
    const messages: Fr[][][][] = [];
    for (const checkpoint of checkpoints) {
      const blocks = await this.stores.blocks.getBlocksForCheckpoint(checkpoint.checkpointNumber);
      messages.push((blocks ?? []).map(block => block.body.txEffects.map(txEffect => txEffect.l2ToL1Msgs)));
    }
    return messages;
  }

  getTxEffectMembershipWitness(): Promise<TxEffectMembershipWitness | undefined> {
    return Promise.reject(notUsedBySnapshot('getTxEffectMembershipWitness'));
  }

  getL1SyncPoint(): Promise<L1SyncPoint | undefined> {
    return Promise.reject(notUsedBySnapshot('getL1SyncPoint'));
  }

  getL1Timestamp(): Promise<bigint | undefined> {
    return Promise.reject(notUsedBySnapshot('getL1Timestamp'));
  }

  getSyncedL2SlotNumber(): Promise<SlotNumber | undefined> {
    return Promise.reject(notUsedBySnapshot('getSyncedL2SlotNumber'));
  }

  getSyncedL2EpochNumber(): Promise<EpochNumber | undefined> {
    return Promise.reject(notUsedBySnapshot('getSyncedL2EpochNumber'));
  }

  isEpochComplete(): Promise<boolean> {
    return Promise.reject(notUsedBySnapshot('isEpochComplete'));
  }

  syncImmediate(): Promise<void> {
    return Promise.reject(notUsedBySnapshot('syncImmediate'));
  }
}

function notUsedBySnapshot(method: string): Error {
  return new Error(
    `${method} is not used by any snapshot read path; implement it from the captured meta if a new one needs it.`,
  );
}
