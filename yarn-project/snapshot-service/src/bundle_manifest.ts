import { type Logger, createLogger } from '@aztec-labs/foundation/log';

import { mkdtemp, rm, writeFile } from 'fs/promises';
import { dirname, join, resolve } from 'path';

import { type PortalFreezeReader, assertPortalFreezes } from './portal_freeze.js';
import { SnapshotDataSource } from './snapshot_data_source.js';
import { openSnapshotDatabase } from './snapshot_database.js';
import { openWorldStateTrees } from './snapshot_world_state.js';

/** Bumped when a field of {@link BundleManifest} changes meaning. */
export const BUNDLE_FORMAT_VERSION = 1;

/** The service build that wrote a bundle and that its recipients run. */
export interface BundleService {
  commit: string;
  imageId: string;
  imageTag: string;
}

/** What a published snapshot bundle holds, as `manifest.json` records it. */
export interface BundleManifest {
  bundleFormatVersion: number;
  l1ChainId: number;
  rollupVersion: number;
  rollupAddress: string;
  aztecVersion: string;
  snapshotFormatVersion: number;
  pinnedBlockNumber: number;
  pinnedCheckpointNumber: number;
  pinnedArchiveRoot: string;
  portals: { address: string; freezeCheckpointNumber: number; freezeArchive: string }[];
  service: BundleService;
}

export interface WriteBundleManifestOptions {
  dataDir: string;
  /** Path of the `manifest.json` to write. */
  out: string;
  /** Chain id of the L1 RPC the portals are read from. */
  l1ChainId: number;
  portals: PortalFreezeReader[];
  service: BundleService;
  /** Where the empty genesis trees are opened. Defaults to a new directory beside `dataDir`. */
  scratchDir?: string;
  mapSizeKb?: number;
  logger?: Logger;
}

/**
 * Checks each portal's freeze against the snapshot, as `verify --portal` does, and writes the bundle manifest.
 * Throws, and writes nothing, when the L1 RPC is another chain or a portal does not match.
 */
export async function writeBundleManifest(options: WriteBundleManifestOptions): Promise<BundleManifest> {
  const logger = options.logger ?? createLogger('snapshot-service:bundle');
  if (options.portals.length === 0) {
    throw new Error('A bundle needs at least one portal to check the snapshot against.');
  }
  const database = await openSnapshotDatabase({ dataDir: options.dataDir, mapSizeKb: options.mapSizeKb });
  let scratchDir: string | undefined;
  try {
    const meta = await database.meta.require();
    if (options.l1ChainId !== meta.nodeInfo.l1ChainId) {
      throw new Error(
        `L1 RPC reports chain id ${options.l1ChainId}, but the snapshot is of a rollup on chain ` +
          `${meta.nodeInfo.l1ChainId}.`,
      );
    }
    // The data source needs the genesis header, which only the world state computes.
    scratchDir = await mkdtemp(
      join(options.scratchDir ?? dirname(resolve(options.dataDir)), 'snapshot-service-bundle-'),
    );
    const worldState = await openWorldStateTrees({ dataDir: scratchDir, meta, mapSizeKb: options.mapSizeKb });
    try {
      const dataSource = new SnapshotDataSource(database.stores, meta, database.meta, worldState.getInitialHeader());
      const freezes = await assertPortalFreezes(
        options.portals,
        {
          pinnedBlockNumber: meta.pinnedBlockNumber,
          pinnedCheckpointNumber: meta.pinnedCheckpointNumber,
          getBlockData: query => dataSource.getBlockData(query),
        },
        logger,
      );
      const pinnedBlock = await dataSource.getBlockData({ number: meta.pinnedBlockNumber });
      if (!pinnedBlock) {
        throw new Error(`Snapshot holds no block ${meta.pinnedBlockNumber}, its own pin.`);
      }
      const manifest: BundleManifest = {
        bundleFormatVersion: BUNDLE_FORMAT_VERSION,
        l1ChainId: meta.nodeInfo.l1ChainId,
        rollupVersion: meta.nodeInfo.rollupVersion,
        rollupAddress: meta.nodeInfo.l1ContractAddresses.rollupAddress.toString(),
        aztecVersion: meta.aztecVersion,
        snapshotFormatVersion: meta.formatVersion,
        pinnedBlockNumber: Number(meta.pinnedBlockNumber),
        pinnedCheckpointNumber: Number(meta.pinnedCheckpointNumber),
        pinnedArchiveRoot: pinnedBlock.archive.root.toString(),
        portals: freezes.map(freeze => ({
          address: freeze.address.toString(),
          freezeCheckpointNumber: Number(freeze.checkpointNumber),
          freezeArchive: freeze.archive.toString(),
        })),
        service: options.service,
      };
      await writeFile(options.out, JSON.stringify(manifest, null, 2) + '\n');
      logger.info(`Wrote ${options.out}: block ${manifest.pinnedBlockNumber}, ${freezes.length} portals match`);
      return manifest;
    } finally {
      await worldState.close();
    }
  } finally {
    await database.close();
    if (scratchDir !== undefined) {
      await rm(scratchDir, { recursive: true, force: true });
    }
  }
}
