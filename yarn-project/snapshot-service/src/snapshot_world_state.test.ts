import { BlockNumber, TreeLeafIndex } from '@aztec-labs/foundation/branded-types';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { createLogger } from '@aztec-labs/foundation/log';
import { L2Block } from '@aztec-labs/stdlib/block';
import { MAX_LOGS_PER_TAG } from '@aztec-labs/stdlib/interfaces/client';
import { AppendOnlyTreeSnapshot } from '@aztec-labs/stdlib/trees';
import { BlockHeader, PartialStateReference, StateReference } from '@aztec-labs/stdlib/tx';
import { WORLD_STATE_DB_VERSION, WORLD_STATE_DIR } from '@aztec-labs/world-state';

import { describe, expect, it, jest } from '@jest/globals';
import { cp, mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

import { openSnapshotDatabase } from './snapshot_database.js';
import { SnapshotReader } from './snapshot_reader.js';
import { assertBlockMatchesTrees, openWorldStateTrees } from './snapshot_world_state.js';
import { type TestSnapshot, makeTestSnapshot } from './test/test_snapshot.js';
import { verifySnapshot } from './verify.js';

/** A copy of the block whose header commits to a state the block's own body does not produce. */
function withBrokenHeader(block: L2Block, change: 'noteHashRoot' | 'noteHashSize'): L2Block {
  const { partial, l1ToL2MessageTree } = block.header.state;
  const noteHashTree =
    change === 'noteHashRoot'
      ? new AppendOnlyTreeSnapshot(Fr.random(), partial.noteHashTree.nextAvailableLeafIndex)
      : new AppendOnlyTreeSnapshot(
          partial.noteHashTree.root,
          TreeLeafIndex(partial.noteHashTree.nextAvailableLeafIndex + 1),
        );
  const state = new StateReference(
    l1ToL2MessageTree,
    new PartialStateReference(noteHashTree, partial.nullifierTree, partial.publicDataTree),
  );
  const header = BlockHeader.from({ ...block.header, state });
  return new L2Block(block.archive, header, block.body, block.checkpointNumber, block.indexWithinCheckpoint);
}

/**
 * Rewrites the second checkpoint with a note hash its header does not account for. The block hash is unchanged, so
 * the archive still chains and the block store accepts it; only the trees can catch it.
 */
async function tamperWithSecondBlock(fixture: TestSnapshot): Promise<void> {
  const database = await openSnapshotDatabase({
    dataDir: fixture.dataDir,
    genesisBlockHash: fixture.meta.genesisBlockHash,
  });
  const tampered = fixture.checkpoints[1];
  tampered.checkpoint.blocks[0].body.txEffects[0].noteHashes[0] = new Fr(999);
  await database.stores.blocks.addCheckpoints([tampered], { force: true });
  await database.close();
}

describe('snapshot world state', () => {
  it('reuses trees that already stand at the pinned block', async () => {
    const fixture = await makeTestSnapshot({ checkpointCount: 2 });
    try {
      const first = await SnapshotReader.open({ dataDir: fixture.dataDir });
      await first.close();

      // The second open finds the trees where the first left them, and still answers for every block.
      const second = await SnapshotReader.open({ dataDir: fixture.dataDir });
      try {
        const summary = await second.getWorldState().getStatusSummary();
        expect(summary.unfinalizedBlockNumber).toEqual(fixture.meta.pinnedBlockNumber);
        expect((await second.getBlock(fixture.meta.pinnedBlockNumber))!.number).toEqual(fixture.meta.pinnedBlockNumber);
      } finally {
        await second.close();
      }
    } finally {
      await fixture.cleanup();
    }
  });

  it('refuses to build trees from a block that disagrees with its own header', async () => {
    const fixture = await makeTestSnapshot({ checkpointCount: 2 });
    try {
      await tamperWithSecondBlock(fixture);
      // The native world state checks the state a block commits to as it applies it, so a capture that lies about
      // its own bodies never gets as far as serving a witness.
      await expect(SnapshotReader.open({ dataDir: fixture.dataDir })).rejects.toThrow(
        'block state does not match world state',
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('replays every block on verify, so tampering is caught after the trees were built', async () => {
    const fixture = await makeTestSnapshot({ checkpointCount: 2 });
    try {
      const build = await SnapshotReader.open({ dataDir: fixture.dataDir });
      await build.close();
      // Serving from here on rebuilds nothing, so only a replay from empty trees can still see this.
      await tamperWithSecondBlock(fixture);
      await expect(
        SnapshotReader.open({ dataDir: fixture.dataDir }).then(reader => reader.close()),
      ).resolves.toBeUndefined();

      const logger = createLogger('snapshot-service:test');
      const reported = jest.spyOn(logger, 'error');
      await expect(verifySnapshot({ dataDir: fixture.dataDir, logger })).resolves.toBeUndefined();
      expect(reported).toHaveBeenCalledWith(expect.stringContaining('block state does not match world state'));
    } finally {
      await fixture.cleanup();
    }
  });

  it('replays a sound snapshot without complaint', async () => {
    const fixture = await makeTestSnapshot({ checkpointCount: 2 });
    try {
      const meta = await verifySnapshot({ dataDir: fixture.dataDir, logger: createLogger('snapshot-service:test') });
      expect(meta!.pinnedBlockNumber).toEqual(fixture.meta.pinnedBlockNumber);
    } finally {
      await fixture.cleanup();
    }
  });

  it('refuses to serve a capture that never finished', async () => {
    const fixture = await makeTestSnapshot({ checkpointCount: 1 });
    try {
      const database = await openSnapshotDatabase({
        dataDir: fixture.dataDir,
        genesisBlockHash: fixture.meta.genesisBlockHash,
      });
      await database.meta.set({ ...fixture.meta, complete: false });
      await database.close();

      await expect(SnapshotReader.open({ dataDir: fixture.dataDir })).rejects.toThrow('did not finish');
    } finally {
      await fixture.cleanup();
    }
  });

  it('refuses to serve a capture written by another aztec release', async () => {
    const fixture = await makeTestSnapshot({ checkpointCount: 1 });
    try {
      const database = await openSnapshotDatabase({
        dataDir: fixture.dataDir,
        genesisBlockHash: fixture.meta.genesisBlockHash,
      });
      await database.meta.set({ ...fixture.meta, archiverDbVersion: fixture.meta.archiverDbVersion + 1 });
      await database.close();

      await expect(SnapshotReader.open({ dataDir: fixture.dataDir })).rejects.toThrow(
        'Recapture from an archival node',
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('refuses to serve a snapshot whose genesis state was captured wrong', async () => {
    const fixture = await makeTestSnapshot({ checkpointCount: 1 });
    try {
      const database = await openSnapshotDatabase({
        dataDir: fixture.dataDir,
        genesisBlockHash: fixture.meta.genesisBlockHash,
      });
      const genesis = { ...fixture.meta.genesis, nullifiers: fixture.meta.genesis.nullifiers.slice(0, 1) };
      await database.meta.set({ ...fixture.meta, genesis });
      await database.close();

      // A prefill that lost a leaf gives a different genesis header, and every witness would be anchored on it.
      await expect(SnapshotReader.open({ dataDir: fixture.dataDir })).rejects.toThrow('genesis block hash');
    } finally {
      await fixture.cleanup();
    }
  });

  it('rebuilds trees that were written under another world-state schema version', async () => {
    const fixture = await makeTestSnapshot({ checkpointCount: 2 });
    try {
      const built = await SnapshotReader.open({ dataDir: fixture.dataDir });
      await built.close();
      // Left inside the trees so the rebuild can be told apart from a reuse: only a delete removes it.
      const sentinel = join(fixture.dataDir, WORLD_STATE_DIR, 'sentinel');
      await writeFile(sentinel, 'built by the previous release');

      const database = await openSnapshotDatabase({
        dataDir: fixture.dataDir,
        genesisBlockHash: fixture.meta.genesisBlockHash,
      });
      await database.meta.set({ ...fixture.meta, worldStateDbVersion: WORLD_STATE_DB_VERSION + 1 });
      await database.close();

      // An aztec release that moves the world-state schema costs one pass over the blocks, not a recapture: after a
      // freeze there may be no node left to recapture from.
      const rebuilt = await SnapshotReader.open({ dataDir: fixture.dataDir });
      try {
        expect((await rebuilt.getBlock(fixture.meta.pinnedBlockNumber))!.number).toEqual(
          fixture.meta.pinnedBlockNumber,
        );
        expect(rebuilt.getMeta().worldStateDbVersion).toBe(WORLD_STATE_DB_VERSION);
      } finally {
        await rebuilt.close();
      }
      await expect(stat(sentinel)).rejects.toThrow();

      // And the stamp is written back, so the next open reuses the trees it just built.
      const reopened = await SnapshotReader.open({ dataDir: fixture.dataDir });
      expect(reopened.getMeta().worldStateDbVersion).toBe(WORLD_STATE_DB_VERSION);
      await reopened.close();
    } finally {
      await fixture.cleanup();
    }
  });

  it('refuses trees that stand at the pinned block but were built from another capture', async () => {
    const mine = await makeTestSnapshot({ checkpointCount: 2 });
    const other = await makeTestSnapshot({ checkpointCount: 2 });
    try {
      const built = await SnapshotReader.open({ dataDir: other.dataDir });
      await built.close();
      // Nothing is replayed when the trees already stand at the pin, so only the archive leaf catches this.
      await rm(join(mine.dataDir, WORLD_STATE_DIR), { recursive: true, force: true });
      await cp(join(other.dataDir, WORLD_STATE_DIR), join(mine.dataDir, WORLD_STATE_DIR), { recursive: true });

      await expect(SnapshotReader.open({ dataDir: mine.dataDir })).rejects.toThrow(
        'These trees were built from a different capture',
      );
    } finally {
      await other.cleanup();
      await mine.cleanup();
    }
  });

  it('rejects a world state that stands above the pinned block', async () => {
    const fixture = await makeTestSnapshot({ checkpointCount: 2 });
    try {
      const built = await SnapshotReader.open({ dataDir: fixture.dataDir });
      await built.close();

      const database = await openSnapshotDatabase({
        dataDir: fixture.dataDir,
        genesisBlockHash: fixture.meta.genesisBlockHash,
      });
      await database.meta.set({ ...fixture.meta, pinnedBlockNumber: BlockNumber(1) });
      await database.close();

      await expect(SnapshotReader.open({ dataDir: fixture.dataDir })).rejects.toThrow('above the pinned block');
    } finally {
      await fixture.cleanup();
    }
  });

  // The native sync rejects most tampering before these comparisons run, so they are exercised on their own.
  describe('assertBlockMatchesTrees', () => {
    it('accepts a block whose header matches the trees, and names what disagrees when it does not', async () => {
      const fixture = await makeTestSnapshot({ checkpointCount: 2 });
      const snapshot = await SnapshotReader.open({ dataDir: fixture.dataDir });
      try {
        const worldState = snapshot.getWorldState();
        const block = fixture.blocks[0];
        await expect(assertBlockMatchesTrees(worldState, block)).resolves.toBeUndefined();

        await expect(assertBlockMatchesTrees(worldState, withBrokenHeader(block, 'noteHashRoot'))).rejects.toThrow(
          `Snapshot note hash tree root mismatch at block ${block.number}`,
        );
        await expect(assertBlockMatchesTrees(worldState, withBrokenHeader(block, 'noteHashSize'))).rejects.toThrow(
          `Snapshot note hash tree size mismatch at block ${block.number}`,
        );

        const wrongArchiveRoot = new L2Block(
          new AppendOnlyTreeSnapshot(Fr.random(), block.archive.nextAvailableLeafIndex),
          block.header,
          block.body,
          block.checkpointNumber,
          block.indexWithinCheckpoint,
        );
        await expect(assertBlockMatchesTrees(worldState, wrongArchiveRoot)).rejects.toThrow(
          `Snapshot archive root mismatch at block ${block.number}`,
        );

        const wrongArchiveSize = new L2Block(
          new AppendOnlyTreeSnapshot(block.archive.root, TreeLeafIndex(block.archive.nextAvailableLeafIndex + 1)),
          block.header,
          block.body,
          block.checkpointNumber,
          block.indexWithinCheckpoint,
        );
        await expect(assertBlockMatchesTrees(worldState, wrongArchiveSize)).rejects.toThrow(
          `Snapshot archive size mismatch at block ${block.number}`,
        );
      } finally {
        await snapshot.close();
        await fixture.cleanup();
      }
    });
  });

  describe('verify', () => {
    it('catches captured blocks whose logs were never indexed', async () => {
      // The trees are built from the block bodies and the logs are a separate index over them, so a replay alone
      // says nothing about the logs. Without this read-back the snapshot would answer no tags and look like a chain
      // where nothing was ever tagged.
      const fixture = await makeTestSnapshot({ checkpointCount: 2 });
      try {
        const database = await openSnapshotDatabase({
          dataDir: fixture.dataDir,
          genesisBlockHash: fixture.meta.genesisBlockHash,
        });
        await database.stores.logs.deleteLogs([fixture.blocks[1]]);
        await database.close();

        const logger = createLogger('snapshot-service:test');
        const reported = jest.spyOn(logger, 'error');
        await expect(verifySnapshot({ dataDir: fixture.dataDir, logger })).resolves.toBeUndefined();
        expect(reported).toHaveBeenCalledWith(
          expect.stringContaining(
            `Snapshot holds block ${fixture.blocks[1].number} but serves no private log for its tag`,
          ),
        );
      } finally {
        await fixture.cleanup();
      }
    });

    it('reads back the log of a block whose tag earlier blocks fill a page with', async () => {
      const fixture = await makeTestSnapshot({ checkpointCount: MAX_LOGS_PER_TAG + 2, privateLogTag: new Fr(77) });
      try {
        await expect(verifySnapshot({ dataDir: fixture.dataDir })).resolves.toBeDefined();
      } finally {
        await fixture.cleanup();
      }
    });

    it('passes over blocks that emitted no private logs', async () => {
      const fixture = await makeTestSnapshot({ checkpointCount: 2, emptyCheckpoints: [2] });
      try {
        await expect(verifySnapshot({ dataDir: fixture.dataDir })).resolves.toMatchObject({ complete: true });
      } finally {
        await fixture.cleanup();
      }
    });

    it('installs the trees it built, so serve starts at the pinned block', async () => {
      const fixture = await makeTestSnapshot({ checkpointCount: 2 });
      try {
        await expect(verifySnapshot({ dataDir: fixture.dataDir })).resolves.toBeDefined();
        const worldState = await openWorldStateTrees({ dataDir: fixture.dataDir, meta: fixture.meta });
        try {
          const summary = await worldState.getStatusSummary();
          expect(summary.unfinalizedBlockNumber).toEqual(fixture.meta.pinnedBlockNumber);
        } finally {
          await worldState.close();
        }
      } finally {
        await fixture.cleanup();
      }
    });

    it('stamps the installed trees with the current schema version, so serve reuses them', async () => {
      const fixture = await makeTestSnapshot({ checkpointCount: 2 });
      try {
        const database = await openSnapshotDatabase({
          dataDir: fixture.dataDir,
          genesisBlockHash: fixture.meta.genesisBlockHash,
        });
        await database.meta.set({ ...fixture.meta, worldStateDbVersion: WORLD_STATE_DB_VERSION + 1 });
        await database.close();
        await expect(verifySnapshot({ dataDir: fixture.dataDir })).resolves.toBeDefined();

        const logger = createLogger('snapshot-service:test');
        const reported = jest.spyOn(logger, 'info');
        const snapshot = await SnapshotReader.open({ dataDir: fixture.dataDir, logger });
        await snapshot.close();
        expect(reported).toHaveBeenCalledWith(expect.stringContaining('world state is at the pinned block'));
      } finally {
        await fixture.cleanup();
      }
    });

    it('leaves the trees of a snapshot that does not verify as they were', async () => {
      const fixture = await makeTestSnapshot({ checkpointCount: 2 });
      try {
        const sentinel = join(fixture.dataDir, WORLD_STATE_DIR, 'sentinel');
        await mkdir(join(fixture.dataDir, WORLD_STATE_DIR));
        await writeFile(sentinel, 'existing trees');
        await tamperWithSecondBlock(fixture);

        await expect(verifySnapshot({ dataDir: fixture.dataDir })).resolves.toBeUndefined();
        await expect(readdir(join(fixture.dataDir, WORLD_STATE_DIR))).resolves.toEqual(['sentinel']);
      } finally {
        await fixture.cleanup();
      }
    });

    it('builds its scratch trees where it is told to, and removes them again', async () => {
      // The default is a sibling of the data directory: a production capture's trees can outgrow a memory-backed
      // system temp directory.
      const fixture = await makeTestSnapshot({ checkpointCount: 1 });
      const scratchDir = await mkdtemp(join(tmpdir(), 'snapshot-service-scratch-'));
      try {
        await verifySnapshot({ dataDir: fixture.dataDir, scratchDir });
        await expect(readdir(scratchDir)).resolves.toEqual([]);
      } finally {
        await rm(scratchDir, { recursive: true, force: true });
        await fixture.cleanup();
      }
    });

    it("checks the snapshot's own trees against the pinned header instead of replaying", async () => {
      const fixture = await makeTestSnapshot({ checkpointCount: 2 });
      try {
        await expect(verifySnapshot({ dataDir: fixture.dataDir })).resolves.toBeDefined();

        const logger = createLogger('snapshot-service:test');
        const reported = jest.spyOn(logger, 'info');
        await expect(
          verifySnapshot({ dataDir: fixture.dataDir, useSnapshotTrees: true, logger }),
        ).resolves.toBeDefined();
        expect(reported).toHaveBeenCalledWith(expect.stringContaining('its trees match the header of block'));
        expect(reported).not.toHaveBeenCalledWith(expect.stringContaining('Building snapshot world state'));
      } finally {
        await fixture.cleanup();
      }
    });

    it('refuses snapshot trees that are missing or were built from another capture', async () => {
      const mine = await makeTestSnapshot({ checkpointCount: 2 });
      const other = await makeTestSnapshot({ checkpointCount: 2 });
      try {
        await expect(verifySnapshot({ dataDir: mine.dataDir, useSnapshotTrees: true })).resolves.toBeUndefined();

        await expect(verifySnapshot({ dataDir: other.dataDir })).resolves.toBeDefined();
        await rm(join(mine.dataDir, WORLD_STATE_DIR), { recursive: true, force: true });
        await cp(join(other.dataDir, WORLD_STATE_DIR), join(mine.dataDir, WORLD_STATE_DIR), { recursive: true });
        await expect(verifySnapshot({ dataDir: mine.dataDir, useSnapshotTrees: true })).resolves.toBeUndefined();
      } finally {
        await other.cleanup();
        await mine.cleanup();
      }
    });
  });
});
