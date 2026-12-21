import { ARCHIVER_DB_VERSION } from '@aztec-labs/archiver';
import {
  type BlockNumber,
  BlockNumberSchema,
  CheckpointNumber,
  CheckpointNumberSchema,
  EpochNumber,
} from '@aztec-labs/foundation/branded-types';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { jsonParseWithSchema, jsonStringify } from '@aztec-labs/foundation/json-rpc';
import { type ZodFor, schemas } from '@aztec-labs/foundation/schemas';
import type { AztecAsyncKVStore, AztecAsyncMap, AztecAsyncSingleton } from '@aztec-labs/kv-store';
import { BlockHash } from '@aztec-labs/stdlib/block';
import { type NodeInfo, NodeInfoSchema } from '@aztec-labs/stdlib/contract';
import { type L1RollupConstants, L1RollupConstantsSchema } from '@aztec-labs/stdlib/epoch-helpers';
import { PublicDataTreeLeaf } from '@aztec-labs/stdlib/trees';
import type { GenesisData } from '@aztec-labs/stdlib/world-state';

import { z } from 'zod';

/** Bumped when a capture written by an older release can no longer be served by this one. */
export const SNAPSHOT_FORMAT_VERSION = 2;

/**
 * The aztec release the stores are written and read by. The two LMDB directories hold aztec's own on-disk formats,
 * so a snapshot is only readable by the release that captured it. Keep in step with the `@aztec-labs/*` versions in
 * package.json.
 */
export const AZTEC_VERSION = '6.3.0-nightly.20261221';

/** The starting point of the world state: what the two indexed trees held before block 1. */
export interface SnapshotGenesis {
  publicData: { slot: Fr; value: Fr }[];
  nullifiers: Fr[];
  timestamp: bigint;
}

/**
 * Everything the snapshot needs that is not already in an archiver store or a world-state tree.
 *
 * It answers the questions a live node answers from L1 (rollup addresses, rollup constants, the genesis prefill)
 * plus the pin that bounds every read.
 */
export interface SnapshotMeta {
  formatVersion: number;
  /** Schema versions of the two aztec stores the capture was written under. */
  archiverDbVersion: number;
  worldStateDbVersion: number;
  aztecVersion: string;
  /** As the source node reported it. Carries the L1 contract addresses the recovery flows need. */
  nodeInfo: NodeInfo;
  /** Contract publication and upgrade indexes accompany the captured blocks. */
  contractDataCaptured?: boolean;
  /** Reads above this block are rejected. Recovery pins it to the frozen tip. */
  pinnedBlockNumber: BlockNumber;
  /** Checkpoint the pinned block ends. A capture always stops on a checkpoint boundary. */
  pinnedCheckpointNumber: CheckpointNumber;
  l1Constants: L1RollupConstants;
  genesis: SnapshotGenesis;
  genesisBlockHash: BlockHash;
  /** Archive root after block 0, which the data source needs to recognize a query for the genesis block. */
  genesisArchiveRoot: Fr;
  /** Set once every capture step finished. An incomplete capture must not be served. */
  complete: boolean;
}

const SnapshotMetaSchema = z.object({
  formatVersion: z.number(),
  archiverDbVersion: z.number(),
  worldStateDbVersion: z.number(),
  aztecVersion: z.string(),
  nodeInfo: NodeInfoSchema,
  contractDataCaptured: z.boolean().optional(),
  pinnedBlockNumber: BlockNumberSchema,
  pinnedCheckpointNumber: CheckpointNumberSchema,
  l1Constants: L1RollupConstantsSchema,
  genesis: z.object({
    publicData: z.array(z.object({ slot: schemas.Fr, value: schemas.Fr })),
    nullifiers: z.array(schemas.Fr),
    timestamp: schemas.BigInt,
  }),
  genesisBlockHash: BlockHash.schema,
  genesisArchiveRoot: schemas.Fr,
  complete: z.boolean(),
}) satisfies ZodFor<SnapshotMeta>;

/** The genesis state in the shape the native world state takes. */
export function toGenesisData(genesis: SnapshotGenesis): GenesisData {
  return {
    prefilledPublicData: genesis.publicData.map(({ slot, value }) => new PublicDataTreeLeaf(slot, value)),
    prefilledNullifiers: genesis.nullifiers,
    genesisTimestamp: genesis.timestamp,
  };
}

/**
 * Holds {@link SnapshotMeta} and the per-epoch L1 Outbox roots.
 */
export class SnapshotMetaStore {
  #meta: AztecAsyncSingleton<string>;
  #outboxRoots: AztecAsyncMap<number, string>;
  #logsWatermark: AztecAsyncSingleton<number>;

  constructor(db: AztecAsyncKVStore) {
    this.#meta = db.openSingleton('snapshot_meta');
    this.#outboxRoots = db.openMap('snapshot_outbox_roots');
    this.#logsWatermark = db.openSingleton('snapshot_logs_watermark');
  }

  async get(): Promise<SnapshotMeta | undefined> {
    const stored = await this.#meta.getAsync();
    return stored === undefined ? undefined : jsonParseWithSchema(stored, SnapshotMetaSchema);
  }

  /**
   * Reads the meta of a snapshot that can be served, rejecting one that is absent, unfinished, or written in a format
   * this build cannot read.
   *
   * A world-state schema mismatch is not refused here: those trees are derived from the archiver stores, so the
   * reader deletes them and builds them again.
   */
  async require(): Promise<SnapshotMeta> {
    const meta = await this.get();
    if (!meta) {
      throw new Error('No snapshot found in this data directory. Run `capture` first.');
    }
    if (meta.formatVersion !== SNAPSHOT_FORMAT_VERSION) {
      throw new Error(
        `Snapshot format version ${meta.formatVersion} cannot be served by this build, which reads version ` +
          `${SNAPSHOT_FORMAT_VERSION}.`,
      );
    }
    if (meta.archiverDbVersion !== ARCHIVER_DB_VERSION) {
      throw new Error(
        `Snapshot was captured against aztec ${meta.aztecVersion} (archiver db ${meta.archiverDbVersion}) but this ` +
          `build reads archiver db ${ARCHIVER_DB_VERSION}. Recapture from an archival node.`,
      );
    }
    if (!meta.complete) {
      throw new Error('Snapshot capture did not finish. Rerun `capture` to continue it.');
    }
    return meta;
  }

  async set(meta: SnapshotMeta): Promise<void> {
    await this.#meta.set(jsonStringify(meta));
  }

  /**
   * Last checkpoint whose private and public logs are indexed. A capture writes it in the same transaction as the
   * checkpoint's blocks, so the two can never disagree; a directory that predates the watermark reports zero and has
   * every log written again.
   */
  async getLogsCheckpointNumber(): Promise<CheckpointNumber> {
    return CheckpointNumber((await this.#logsWatermark.getAsync()) ?? 0);
  }

  async setLogsCheckpointNumber(checkpointNumber: CheckpointNumber): Promise<void> {
    await this.#logsWatermark.set(Number(checkpointNumber));
  }

  async getOutboxRoots(epoch: EpochNumber): Promise<Fr[] | undefined> {
    const stored = await this.#outboxRoots.getAsync(Number(epoch));
    return stored === undefined ? undefined : jsonParseWithSchema(stored, z.array(schemas.Fr));
  }

  async setOutboxRoots(epoch: EpochNumber, roots: Fr[]): Promise<void> {
    await this.#outboxRoots.set(Number(epoch), jsonStringify(roots));
  }

  /** Epochs whose Outbox roots the capture already read. */
  async epochsWithOutboxRoots(): Promise<EpochNumber[]> {
    const epochs: EpochNumber[] = [];
    for await (const epoch of this.#outboxRoots.keysAsync()) {
      epochs.push(EpochNumber(epoch));
    }
    return epochs;
  }
}
