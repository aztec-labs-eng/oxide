import { type ArchiverDataStores, createArchiverDataStores } from '@aztec-labs/archiver';
import { type AztecLMDBStoreV2, openStoreAt } from '@aztec-labs/kv-store/lmdb-v2';
import type { BlockHash } from '@aztec-labs/stdlib/block';

import { mkdir } from 'fs/promises';
import { join } from 'path';

import { SnapshotMetaStore } from './snapshot_meta.js';

/** Subdirectory of the data directory that holds the archiver stores plus the snapshot meta. */
export const ARCHIVER_DIR = 'archiver';

/** LMDB map size per store. It is virtual address space, so it only caps how large the capture may grow. */
export const DEFAULT_MAP_SIZE_KB = 10 * 1024 * 1024;

export interface SnapshotDatabaseOptions {
  dataDir: string;
  /** Defaults to {@link DEFAULT_MAP_SIZE_KB}. */
  mapSizeKb?: number;
  /**
   * Hash of the genesis block, which the log store needs to resolve a genesis `referenceBlock`. The capture reads it
   * from the source node; a reader takes it from the meta and must leave this unset.
   */
  genesisBlockHash?: BlockHash;
}

/** The captured stores of one snapshot: the archiver substores, the meta, and the store they share. */
export interface SnapshotDatabase {
  db: AztecLMDBStoreV2;
  stores: ArchiverDataStores;
  meta: SnapshotMetaStore;
  close(): Promise<void>;
}

/** Opens the archiver half of a snapshot at `dataDir`. */
export async function openSnapshotDatabase(options: SnapshotDatabaseOptions): Promise<SnapshotDatabase> {
  const dir = join(options.dataDir, ARCHIVER_DIR);
  await mkdir(dir, { recursive: true });
  const db = await openStoreAt(dir, options.mapSizeKb ?? DEFAULT_MAP_SIZE_KB);
  const meta = new SnapshotMetaStore(db);
  const genesisBlockHash = options.genesisBlockHash ?? (await meta.require()).genesisBlockHash;
  return {
    db,
    meta,
    stores: createArchiverDataStores(db, genesisBlockHash),
    close: () => db.close(),
  };
}
