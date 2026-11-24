import { BlockNumber } from '@aztec-labs/foundation/branded-types';
import { type Logger, createLogger } from '@aztec-labs/foundation/log';
import type { L2Block } from '@aztec-labs/stdlib/block';
import { SiloedTag } from '@aztec-labs/stdlib/logs';
import { WORLD_STATE_DB_VERSION, WORLD_STATE_DIR } from '@aztec-labs/world-state';

import { mkdtemp, rename, rm } from 'fs/promises';
import { dirname, join, resolve } from 'path';

import { type PortalFreezeReader, assertPortalFreezes } from './portal_freeze.js';
import { redactUrls } from './redact_urls.js';
import { SnapshotDataSource } from './snapshot_data_source.js';
import { openSnapshotDatabase } from './snapshot_database.js';
import type { SnapshotMeta } from './snapshot_meta.js';
import { assertWorldStateAtPinnedBlock, buildWorldState, openWorldStateTrees } from './snapshot_world_state.js';

/** Blocks read from the store per round of the log cross-check. */
const BLOCK_PAGE = 50;

export interface VerifySnapshotOptions {
  dataDir: string;
  /**
   * Where the scratch trees are built. Defaults to a new directory beside `dataDir`. Trees that verify replace the
   * snapshot's own when this directory is on the same filesystem as `dataDir`.
   */
  scratchDir?: string;
  mapSizeKb?: number;
  /** Source portals whose freeze the snapshot must hold. */
  portals?: PortalFreezeReader[];
  /**
   * Checks the trees the snapshot already holds against the pinned block's header instead of replaying every block. It
   * takes minutes instead of hours, but trusts that whoever built the snapshot built its trees and block records from
   * the real chain.
   */
  useSnapshotTrees?: boolean;
  logger?: Logger;
}

/**
 * Checks that a downloaded snapshot arrives with its trees is faithful to itself: every block is replayed into fresh
 * trees and checked against its own header, and a private log of every block that emits one is read back through the
 * log store. With `portals`, it also checks that the snapshot holds each portal's freeze.
 *
 * With `useSnapshotTrees`, the snapshot's own trees are checked against the pinned block's header and nothing is
 * replayed.
 *
 * Returns the `SnapshotMeta` when the snapshot verifies, and undefined when it does not, with the first divergence
 * logged as an error. A snapshot that verifies keeps the trees the replay built, so `serve` does not build them again.
 * A snapshot that does not verify is left as it was.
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
    if (!options.useSnapshotTrees) {
      const scratchParent = options.scratchDir ?? dirname(resolve(options.dataDir));
      scratchDir = await mkdtemp(join(scratchParent, 'snapshot-service-verify-'));
    }
    const treesDir = scratchDir ?? options.dataDir;
    const worldState = await openWorldStateTrees({ dataDir: treesDir, meta, mapSizeKb: options.mapSizeKb });
    let verified: SnapshotMeta | undefined;
    try {
      const dataSource = new SnapshotDataSource(database.stores, meta, database.meta, worldState.getInitialHeader());
      // Before the replay, so a snapshot that misses a freeze fails fast.
      await assertPortalFreezes(
        options.portals ?? [],
        {
          pinnedBlockNumber: meta.pinnedBlockNumber,
          pinnedCheckpointNumber: meta.pinnedCheckpointNumber,
          getBlockData: query => dataSource.getBlockData(query),
        },
        logger,
      );
      if (options.useSnapshotTrees) {
        // serve deletes trees stamped with another schema version and builds them again.
        if (meta.worldStateDbVersion !== WORLD_STATE_DB_VERSION) {
          throw new Error(
            `Snapshot trees were written under world-state schema version ${meta.worldStateDbVersion}, and this ` +
              `build reads ${WORLD_STATE_DB_VERSION}. Replay the blocks to build the trees.`,
          );
        }
        await assertWorldStateAtPinnedBlock(worldState, dataSource, meta);
      } else {
        await buildWorldState(worldState, dataSource, meta, logger);
      }

      // The logs are indexed beside the trees rather than proved by them, so without this check nothing would notice
      // a block whose logs went missing.
      const logCount = await assertPrivateLogsAreServed(dataSource, meta, logger);

      const pinnedBlock = (await dataSource.getBlockData({ number: meta.pinnedBlockNumber }))!;
      const trees = options.useSnapshotTrees
        ? `its trees match the header of block ${meta.pinnedBlockNumber}`
        : `rebuilds cleanly: blocks 1 to ${meta.pinnedBlockNumber}, checkpoints 1 to ${meta.pinnedCheckpointNumber}`;
      logger.info(
        `Snapshot at ${options.dataDir} ${trees}, ${logCount} private logs served, captured against aztec ` +
          `${meta.aztecVersion}`,
      );
      if (!options.portals?.length) {
        logger.info(
          `A snapshot that verifies is self-consistent, not necessarily the real chain. Pass --portal to check it ` +
            `against each portal's freeze on L1, or check its pinned archive root ${pinnedBlock.archive.root} ` +
            `against another source of truth.`,
        );
      }
      verified = meta;
    } catch (err) {
      logger.error(
        `Snapshot at ${options.dataDir} did NOT verify: ${redactUrls(err instanceof Error ? err.message : String(err))}`,
      );
    } finally {
      await worldState.close();
    }
    if (verified && scratchDir !== undefined && (await installWorldStateTrees(scratchDir, options.dataDir, logger))) {
      // serve deletes trees stamped with another schema version.
      if (meta.worldStateDbVersion !== WORLD_STATE_DB_VERSION) {
        await database.meta.set({ ...meta, worldStateDbVersion: WORLD_STATE_DB_VERSION });
      }
    }
    return verified;
  } finally {
    await database.close();
    if (scratchDir !== undefined) {
      await rm(scratchDir, { recursive: true, force: true });
    }
  }
}

/**
 * Replaces the snapshot's trees with the verified scratch trees. The scratch trees move in beside the old ones first,
 * so a scratch directory on another filesystem leaves the snapshot as it was.
 */
async function installWorldStateTrees(scratchDir: string, dataDir: string, logger: Logger): Promise<boolean> {
  const target = join(dataDir, WORLD_STATE_DIR);
  const staged = `${target}.verified`;
  await rm(staged, { recursive: true, force: true });
  try {
    await rename(join(scratchDir, WORLD_STATE_DIR), staged);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') {
      throw err;
    }
    logger.warn(
      `Scratch directory ${scratchDir} is on another filesystem than ${dataDir}, so verify cannot keep the trees it ` +
        `built. serve will build them again.`,
    );
    return false;
  }
  await rm(target, { recursive: true, force: true });
  await rename(staged, target);
  logger.verbose(`Installed the verified world-state trees at ${target}`);
  return true;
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
    for (const entry of tagged) {
      // The query is bound to the block. A tag returns one page of logs, oldest first, and many blocks can reuse a tag.
      const [logs] = await dataSource.getPrivateLogsByTags({
        tags: [entry.tag],
        fromBlock: entry.blockNumber,
        toBlock: BlockNumber(entry.blockNumber + 1),
      });
      if (!logs?.some(log => log.blockNumber === entry.blockNumber)) {
        throw new Error(
          `Snapshot holds block ${entry.blockNumber} but serves no private log for its tag ${entry.tag}. The log ` +
            `store did not index this block. Recapture into this directory to repair it.`,
        );
      }
      checked++;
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
