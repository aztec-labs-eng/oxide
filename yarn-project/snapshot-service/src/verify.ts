import { BlockNumber } from '@aztec-labs/foundation/branded-types';
import { type Logger, createLogger } from '@aztec-labs/foundation/log';
import type { L2Block } from '@aztec-labs/stdlib/block';
import { MAX_RPC_LEN } from '@aztec-labs/stdlib/interfaces/client';
import { SiloedTag } from '@aztec-labs/stdlib/logs';

import { mkdtemp, rm } from 'fs/promises';
import { dirname, join, resolve } from 'path';

import { SnapshotDataSource } from './snapshot_data_source.js';
import { openSnapshotDatabase } from './snapshot_database.js';
import type { SnapshotMeta } from './snapshot_meta.js';
import { buildWorldState, openWorldStateTrees } from './snapshot_world_state.js';

/** Blocks read from the store per round of the log cross-check. */
const BLOCK_PAGE = 50;

export interface VerifySnapshotOptions {
  dataDir: string;
  /**
   * Where the scratch trees are built. Defaults to a new directory beside `dataDir`. The scratch trees are deleted
   * afterwards.
   */
  scratchDir?: string;
  mapSizeKb?: number;
  logger?: Logger;
}

/**
 * Checks that a downloaded snapshot arrives with its trees is faithful to itself: every block is replayed into fresh
 * trees and checked against its own header, and a private log of every block that emits one is read back through the
 * log store.
 *
 * Returns the `SnapshotMeta` when the snapshot verifies, and undefined when it does not, with the first divergence
 * logged as an error.
 *
 * Throws when there is nothing to verify: no snapshot in the directory, or one with different schema this build cannot
 * read.
 */
export async function verifySnapshot(options: VerifySnapshotOptions): Promise<SnapshotMeta | undefined> {
  const logger = options.logger ?? createLogger('snapshot-service:verify');
  const database = await openSnapshotDatabase({ dataDir: options.dataDir, mapSizeKb: options.mapSizeKb });
  let scratchDir: string | undefined;
  try {
    const meta = await database.meta.require();
    const scratchParent = options.scratchDir ?? dirname(resolve(options.dataDir));
    scratchDir = await mkdtemp(join(scratchParent, 'snapshot-service-verify-'));
    const worldState = await openWorldStateTrees({ dataDir: scratchDir, meta, mapSizeKb: options.mapSizeKb });
    try {
      const dataSource = new SnapshotDataSource(database.stores, meta, database.meta, worldState.getInitialHeader());
      await buildWorldState(worldState, dataSource, meta, logger);

      // The logs are indexed beside the trees rather than proved by them, so without this check nothing would notice
      // a block whose logs went missing.
      const logCount = await assertPrivateLogsAreServed(dataSource, meta, logger);

      const pinnedBlock = (await dataSource.getBlockData({ number: meta.pinnedBlockNumber }))!;
      logger.info(
        `Snapshot at ${options.dataDir} rebuilds cleanly: blocks 1 to ${meta.pinnedBlockNumber}, checkpoints 1 to ` +
          `${meta.pinnedCheckpointNumber}, ${logCount} private logs served, captured against aztec ` +
          `${meta.aztecVersion}`,
      );
      logger.info(
        `A snapshot that verifies is self-consistent, not necessarily the real chain. Check its pinned archive root ` +
          `${pinnedBlock.archive.root} against a source of truth (after a freeze: the portal's frozen archive on L1) ` +
          `before relying on it.`,
      );
      return meta;
    } catch (err) {
      logger.error(`Snapshot at ${options.dataDir} did NOT verify: ${err instanceof Error ? err.message : err}`);
      return undefined;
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

/**
 * Reads back one private log of every captured block that emits any, by the tag the block body carries.
 *
 * The world-state replay says nothing about the log store: the trees are built from the block bodies, and the logs
 * are a separate index over the same bodies. A block whose logs were never indexed replays without complaint and
 * then answers no tags, which is silence a caller cannot tell from a chain where nothing was tagged for them. One
 * lookup per block is enough to catch it.
 */
async function assertPrivateLogsAreServed(
  dataSource: SnapshotDataSource,
  meta: SnapshotMeta,
  logger: Logger,
): Promise<number> {
  let checked = 0;
  for (let from = 1; from <= Number(meta.pinnedBlockNumber); from += BLOCK_PAGE) {
    const limit = Math.min(BLOCK_PAGE, Number(meta.pinnedBlockNumber) - from + 1);
    const blocks = await dataSource.getBlocks({ from: BlockNumber(from), limit });
    const expected = blocks.map(block => ({ blockNumber: block.number, tag: firstPrivateLogTag(block) }));
    const tagged = expected.filter((entry): entry is { blockNumber: BlockNumber; tag: SiloedTag } => !!entry.tag);
    for (let start = 0; start < tagged.length; start += MAX_RPC_LEN) {
      const batch = tagged.slice(start, start + MAX_RPC_LEN);
      const results = await dataSource.getPrivateLogsByTags({ tags: batch.map(entry => entry.tag) });
      batch.forEach((entry, index) => {
        if (!results[index]?.some(log => log.blockNumber === entry.blockNumber)) {
          throw new Error(
            `Snapshot holds block ${entry.blockNumber} but serves no private log for its tag ${entry.tag}. The log ` +
              `store did not index this block. Recapture into this directory to repair it.`,
          );
        }
      });
      checked += batch.length;
    }
  }
  logger.verbose(`Read back a private log of each of the ${checked} captured blocks that emit one`);
  return checked;
}

/** The siloed tag of the block's first private log, or nothing when the block emitted none. */
function firstPrivateLogTag(block: L2Block): SiloedTag | undefined {
  for (const txEffect of block.body.txEffects) {
    const log = txEffect.privateLogs[0];
    if (log) {
      return new SiloedTag(log.fields[0]);
    }
  }
  return undefined;
}
