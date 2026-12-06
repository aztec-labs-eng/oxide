import { BlockNumber, CheckpointNumber, EpochNumber } from '@aztec-labs/foundation/branded-types';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { BlockHash, type L2BlockSource } from '@aztec-labs/stdlib/block';
import { LogCursor, SiloedTag } from '@aztec-labs/stdlib/logs';
import type { L1ToL2MessageSource } from '@aztec-labs/stdlib/messaging';
import { MerkleTreeId } from '@aztec-labs/stdlib/trees';
import { type MinedTxReceipt, TxHash, TxStatus } from '@aztec-labs/stdlib/tx';

import { markConstrained } from '@oxide/oxide-lib/constrained.js';
import {
  verifyArchiveMembership,
  verifyL1ToL2MessageMembership,
  verifyNullifierNonMembership,
  verifyPublicDataMembership,
} from '@oxide/oxide-lib/membership.js';

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';

import { AZTEC_VERSION } from './snapshot_meta.js';
import { SnapshotReader } from './snapshot_reader.js';
import { SnapshotWorldStateQueries } from './snapshot_world_state_queries.js';
import { type TestSnapshot, makeTestSnapshot } from './test/test_snapshot.js';

const CHECKPOINT_COUNT = 3;
const TXS_PER_BLOCK = 2;

describe('SnapshotReader', () => {
  let fixture: TestSnapshot;
  let snapshot: SnapshotReader;

  beforeAll(async () => {
    fixture = await makeTestSnapshot({ checkpointCount: CHECKPOINT_COUNT, txsPerBlock: TXS_PER_BLOCK });
    snapshot = await SnapshotReader.open({ dataDir: fixture.dataDir });
  });

  afterAll(async () => {
    await snapshot?.close();
    await fixture?.cleanup();
  });

  describe('chain data', () => {
    it('reports the node info and the tips of the capture', async () => {
      expect(await snapshot.getNodeInfo()).toEqual({ ...fixture.meta.nodeInfo, enr: undefined });
      expect(await snapshot.getBlockNumber()).toEqual(BlockNumber(CHECKPOINT_COUNT));
      expect(await snapshot.getBlockNumber('proven')).toEqual(BlockNumber(CHECKPOINT_COUNT));
      expect(await snapshot.getBlockNumber('finalized')).toEqual(BlockNumber(CHECKPOINT_COUNT));
      expect(await snapshot.getBlockNumber('checkpointed')).toEqual(BlockNumber(CHECKPOINT_COUNT));
    });

    it('never advertises the P2P identity of the node the capture read', async () => {
      // That node is gone by the time a snapshot is served, so an ENR would only send a client looking for it.
      const withEnr = await makeTestSnapshot({ checkpointCount: 1, nodeEnr: 'enr:-a-node-that-no-longer-runs' });
      const reader = await SnapshotReader.open({ dataDir: withEnr.dataDir });
      try {
        expect(reader.getMeta().nodeInfo.enr).toBe('enr:-a-node-that-no-longer-runs');
        expect((await reader.getNodeInfo()).enr).toBeUndefined();
        expect((await reader.getNodeInfo()).nodeVersion).toEqual(fixture.meta.nodeInfo.nodeVersion);
      } finally {
        await reader.close();
        await withEnr.cleanup();
      }
    });

    it('resolves the latest tag to the pinned block', async () => {
      expect((await snapshot.getBlock('latest'))!.number).toEqual(BlockNumber(CHECKPOINT_COUNT));
      expect((await snapshot.getBlock({ tag: 'proposed' }))!.number).toEqual(BlockNumber(CHECKPOINT_COUNT));
      expect((await snapshot.getBlockData({ tag: 'checkpointed' }))!.header.getBlockNumber()).toEqual(
        BlockNumber(CHECKPOINT_COUNT),
      );
    });

    it('refuses a block range that starts below block 1, as the node does', async () => {
      // A range read walks physical blocks and never prepends the synthetic genesis block, so it says so rather
      // than answering with one block fewer than asked for.
      await expect(snapshot.getBlocks(BlockNumber.ZERO, 2)).rejects.toThrow("'from' must be >= 1");
    });

    it('serves blocks by number, hash and archive root', async () => {
      const block = fixture.blocks[1];
      const hash = await block.hash();
      expect((await snapshot.getBlock(block.number))!.hash).toEqual(hash);
      expect((await snapshot.getBlockData({ hash }))!.header.toBuffer()).toEqual(block.header.toBuffer());
      expect((await snapshot.getBlockData({ archive: block.archive.root }))!.blockHash).toEqual(hash);
    });

    it('reads an anchor by its hash, and rejects an anchor at another height', async () => {
      const block = fixture.blocks[1];
      const hash = await block.hash();
      expect((await snapshot.getBlockData({ number: block.number, hash }))!.blockHash).toEqual(hash);
      expect((await snapshot.getBlock({ number: block.number, hash }, { includeTransactions: true }))!.hash).toEqual(
        hash,
      );
      await expect(
        snapshot.getBlockData({ number: BlockNumber(1), hash: await fixture.blocks[2].hash() }),
      ).rejects.toThrow('not the requested block');
      expect(await snapshot.getBlockData({ number: block.number, hash: BlockHash.random() })).toBeUndefined();
    });

    it('serves the genesis block', async () => {
      const genesis = await snapshot.getBlockData(BlockNumber.ZERO);
      expect(genesis!.blockHash).toEqual(fixture.meta.genesisBlockHash);
      expect(genesis!.archive.root).toEqual(fixture.meta.genesisArchiveRoot);
    });

    it('includes bodies only when asked, and pages', async () => {
      expect((await snapshot.getBlock(BlockNumber(1)))!.body).toBeUndefined();
      expect((await snapshot.getBlock(BlockNumber(1), { includeTransactions: true }))!.body).toBeDefined();
      expect(await snapshot.getBlocks(BlockNumber(2), 10)).toHaveLength(CHECKPOINT_COUNT - 1);
      expect(await snapshot.getBlock(BlockNumber(CHECKPOINT_COUNT + 1))).toBeUndefined();
    });

    it('serves checkpoint metadata by range and by epoch', async () => {
      const byRange = await snapshot.getCheckpointsData({ from: CheckpointNumber(1), limit: 10 });
      expect(byRange).toHaveLength(CHECKPOINT_COUNT);
      expect(byRange[0].startBlock).toEqual(BlockNumber(1));
      // Every checkpoint of the fixture falls in the first epoch.
      expect(await snapshot.getCheckpointsData({ epoch: EpochNumber(0) })).toHaveLength(CHECKPOINT_COUNT);
      expect(await snapshot.getCheckpointsData({ epoch: EpochNumber(1) })).toEqual([]);
    });

    it('serves checkpoint metadata anchored at a slot, in either direction', async () => {
      // The fixture puts checkpoint n at slot 10n, so slot 20 anchors on the second checkpoint.
      const slot = fixture.checkpoints[1].checkpoint.header.slotNumber;
      const ascending = await snapshot.getCheckpointsData({ fromSlot: slot, limit: 10 });
      expect(ascending.map(checkpoint => checkpoint.checkpointNumber)).toEqual([2, 3]);

      const descending = await snapshot.getCheckpointsData({ fromSlot: slot, limit: 10, reverse: true });
      expect(descending.map(checkpoint => checkpoint.checkpointNumber)).toEqual([2, 1]);
      expect(await snapshot.getCheckpointsData({ fromSlot: slot, limit: 1, reverse: true })).toHaveLength(1);
    });

    it('serves tx effects and receipts', async () => {
      const block = fixture.blocks[2];
      const txEffect = block.body.txEffects[1];
      const indexed = (await snapshot.getTxEffect(txEffect.txHash))!;
      expect(indexed.data.txHash).toEqual(txEffect.txHash);
      expect(indexed.l2BlockNumber).toEqual(block.number);
      expect(indexed.txIndexInBlock).toBe(1);

      const receipt = (await snapshot.getTxReceipt(txEffect.txHash)) as MinedTxReceipt;
      expect(receipt.txHash).toEqual(txEffect.txHash);
      expect(receipt.status).toBe(TxStatus.FINALIZED);
      expect(receipt.blockNumber).toEqual(block.number);
      expect(receipt.epochNumber).toEqual(EpochNumber(0));
      expect(receipt.txEffect).toBeUndefined();
      expect((await snapshot.getTxReceipt(txEffect.txHash, { includeTxEffect: true })).txEffect).toEqual(txEffect);
    });

    it('reports an unknown tx dropped rather than throwing', async () => {
      const receipt = await snapshot.getTxReceipt(TxHash.random());
      expect(receipt.status).toBe(TxStatus.DROPPED);
      expect(receipt.isDropped()).toBe(true);
      expect(await snapshot.getTxEffect(TxHash.random())).toBeUndefined();
    });

    it('reports a tx above the proven tip as checkpointed', async () => {
      // A snapshot whose proven tip is behind its pin still answers for the unproven checkpoints it holds.
      const behind = await makeTestSnapshot({ checkpointCount: 2, provenCheckpointNumber: CheckpointNumber(1) });
      const reader = await SnapshotReader.open({ dataDir: behind.dataDir });
      try {
        const proven = await reader.getTxReceipt(behind.blocks[0].body.txEffects[0].txHash);
        const unproven = await reader.getTxReceipt(behind.blocks[1].body.txEffects[0].txHash);
        expect(proven.status).toBe(TxStatus.FINALIZED);
        expect(unproven.status).toBe(TxStatus.CHECKPOINTED);
      } finally {
        await reader.close();
        await behind.cleanup();
      }
    });
  });

  describe('private logs by tags', () => {
    const tagOf = (blockIndex: number, txIndex = 0, logIndex = 0) =>
      new SiloedTag(fixture.blocks[blockIndex].body.txEffects[txIndex].privateLogs[logIndex].fields[0]);

    it('finds a log by its siloed tag', async () => {
      const block = fixture.blocks[0];
      const [found] = await snapshot.getPrivateLogsByTags({ tags: [tagOf(0)] });
      expect(found).toHaveLength(1);
      expect(found[0].txHash).toEqual(block.body.txEffects[0].txHash);
      expect(found[0].blockNumber).toEqual(block.number);
      expect(found[0].logData).toEqual(block.body.txEffects[0].privateLogs[0].getEmittedFields());
      expect(found[0].nullifiers).toBeUndefined();
    });

    it('attaches the tx effects only when asked', async () => {
      const [withEffects] = await snapshot.getPrivateLogsByTags({ tags: [tagOf(0)], includeEffects: true });
      expect(withEffects[0].nullifiers).toEqual(fixture.blocks[0].body.txEffects[0].nullifiers);
      expect(withEffects[0].noteHashes).toEqual(fixture.blocks[0].body.txEffects[0].noteHashes);
    });

    it('returns nothing for an unknown tag, one array per tag', async () => {
      expect(await snapshot.getPrivateLogsByTags({ tags: [new SiloedTag(Fr.random())] })).toEqual([[]]);
      const results = await snapshot.getPrivateLogsByTags({ tags: [tagOf(0), new SiloedTag(Fr.random())] });
      expect(results).toHaveLength(2);
      expect(results[0]).toHaveLength(1);
      expect(results[1]).toHaveLength(0);
    });

    it('honours the block bounds', async () => {
      const tag = tagOf(1);
      expect((await snapshot.getPrivateLogsByTags({ tags: [tag], toBlock: fixture.blocks[1].number }))[0]).toEqual([]);
      expect(
        (
          await snapshot.getPrivateLogsByTags({
            tags: [tag],
            toBlock: BlockNumber(Number(fixture.blocks[1].number) + 1),
          })
        )[0],
      ).toHaveLength(1);
      expect((await snapshot.getPrivateLogsByTags({ tags: [tag], fromBlock: fixture.blocks[2].number }))[0]).toEqual(
        [],
      );
    });

    it('resumes strictly after a cursor and caps the page', async () => {
      const tag = tagOf(1);
      const [[log]] = await snapshot.getPrivateLogsByTags({ tags: [tag] });
      const [resumed] = await snapshot.getPrivateLogsByTags({
        tags: [{ tag, afterLog: LogCursor.fromLog(log) }],
      });
      expect(resumed).toEqual([]);
      expect((await snapshot.getPrivateLogsByTags({ tags: [tag], limitPerTag: 1 }))[0]).toHaveLength(1);
    });

    it('restricts to one tx when given its hash', async () => {
      const block = fixture.blocks[1];
      const [mine] = await snapshot.getPrivateLogsByTags({
        tags: [tagOf(1)],
        txHash: block.body.txEffects[0].txHash,
      });
      expect(mine).toHaveLength(1);
      const [other] = await snapshot.getPrivateLogsByTags({
        tags: [tagOf(1)],
        txHash: block.body.txEffects[1].txHash,
      });
      expect(other).toEqual([]);
    });

    it('rejects a reference block the snapshot does not hold', async () => {
      const referenceBlock = await fixture.blocks[1].hash();
      await expect(snapshot.getPrivateLogsByTags({ tags: [tagOf(0)], referenceBlock })).resolves.toHaveLength(1);
      await expect(
        snapshot.getPrivateLogsByTags({ tags: [tagOf(0)], referenceBlock: BlockHash.random() }),
      ).rejects.toThrow();
    });
  });

  describe('membership witnesses', () => {
    it('proves a block hash against the anchor header archive root', async () => {
      const anchor = fixture.blocks[2];
      const target = fixture.blocks[0];
      const witness = (await snapshot.getBlockHashMembershipWitness(anchor.number, await target.hash()))!;
      expect(witness.leafIndex).toBe(1n);
      // A block header commits to the archive as of the previous block, which is the root the witness matches.
      await verifyArchiveMembership(
        await target.hash(),
        witness,
        markConstrained(anchor.header.lastArchive.root, 'test'),
      );
    });

    it('rejects an anchor-header witness at the block after the pinned tip, as the node does', async () => {
      // A node needs the reference block itself, because the witness is against that block's `lastArchive`.
      const target = fixture.blocks[1];
      await expect(
        snapshot.getBlockHashMembershipWitness(BlockNumber(CHECKPOINT_COUNT + 1), await target.hash()),
      ).rejects.toThrow('above the snapshot');
    });

    it('rejects an anchor-header witness at a reference block that the snapshot does not hold', async () => {
      await expect(
        snapshot.getBlockHashMembershipWitness(BlockHash.random(), await fixture.blocks[0].hash()),
      ).rejects.toThrow('is not in the snapshot');
    });
    describe('at an exact archive root', () => {
      it('proves a block hash against the archive of the pinned tip, with no block after it', async () => {
        // The frozen chain stops at its tip, so the witness has to come from the tip's own archive.
        const tip = fixture.blocks[CHECKPOINT_COUNT - 1];
        expect(await snapshot.getBlockData(BlockNumber(CHECKPOINT_COUNT + 1))).toBeUndefined();
        for (const target of [fixture.blocks[0], fixture.blocks[1], tip]) {
          const witness = (await snapshot.getBlockHashMembershipWitnessAtArchive(
            { archive: tip.archive.root },
            await target.hash(),
          ))!;
          expect(witness.leafIndex).toBe(BigInt(target.number));
          await verifyArchiveMembership(await target.hash(), witness, markConstrained(tip.archive.root, 'test'));
        }
      });

      it('proves a block hash against the archive of an earlier checkpoint', async () => {
        const checkpointEnd = fixture.blocks[1];
        const target = fixture.blocks[0];
        const witness = (await snapshot.getBlockHashMembershipWitnessAtArchive(
          { archive: checkpointEnd.archive.root },
          await target.hash(),
        ))!;
        await verifyArchiveMembership(
          await target.hash(),
          witness,
          markConstrained(checkpointEnd.archive.root, 'test'),
        );
      });

      it('returns undefined for a block hash that is not in the archive', async () => {
        const checkpointEnd = fixture.blocks[1];
        const later = fixture.blocks[2];
        expect(
          await snapshot.getBlockHashMembershipWitnessAtArchive(
            { archive: checkpointEnd.archive.root },
            await later.hash(),
          ),
        ).toBeUndefined();
        expect(
          await snapshot.getBlockHashMembershipWitnessAtArchive(
            { archive: checkpointEnd.archive.root },
            BlockHash.random(),
          ),
        ).toBeUndefined();
      });

      it('rejects an archive root that the snapshot does not know', async () => {
        await expect(
          snapshot.getBlockHashMembershipWitnessAtArchive({ archive: Fr.random() }, await fixture.blocks[0].hash()),
        ).rejects.toThrow('is not in the snapshot');
      });

      it('rejects a root that the world state at the resolved block does not hold', async () => {
        // A block store whose archive index points a root at a block with another archive. The root check comes
        // before the leaf lookup, so the target is not reported as absent.
        const block = await snapshot.getBlockData(fixture.blocks[1].number);
        const queries = new SnapshotWorldStateQueries({
          worldState: snapshot.getWorldState(),
          blockSource: { getBlockData: () => Promise.resolve(block) } as unknown as L2BlockSource,
          l1ToL2MessageSource: {} as L1ToL2MessageSource,
          pinnedBlockNumber: fixture.meta.pinnedBlockNumber,
        });
        await expect(
          queries.getBlockHashMembershipWitnessAtArchive({ archive: Fr.random() }, BlockHash.random()),
        ).rejects.toThrow('is not available');
      });

      it('serves the genesis archive', async () => {
        const witness = (await snapshot.getBlockHashMembershipWitnessAtArchive(
          { archive: fixture.meta.genesisArchiveRoot },
          fixture.meta.genesisBlockHash,
        ))!;
        expect(witness.leafIndex).toBe(0n);
        await verifyArchiveMembership(
          fixture.meta.genesisBlockHash,
          witness,
          markConstrained(fixture.meta.genesisArchiveRoot, 'test'),
        );
      });

      it('uses only the archive when an in-process caller passes another selector as well', async () => {
        const checkpointEnd = fixture.blocks[1];
        const target = fixture.blocks[1];
        const reference = { archive: checkpointEnd.archive.root, number: BlockNumber(CHECKPOINT_COUNT) };
        const witness = (await snapshot.getBlockHashMembershipWitnessAtArchive(reference, await target.hash()))!;
        await verifyArchiveMembership(
          await target.hash(),
          witness,
          markConstrained(checkpointEnd.archive.root, 'test'),
        );
      });
    });

    it('has no archive witness at the genesis block', async () => {
      expect(
        await snapshot.getBlockHashMembershipWitness(BlockNumber.ZERO, fixture.meta.genesisBlockHash),
      ).toBeUndefined();
    });

    it('serves the trees as they stood at the genesis block', async () => {
      // Block 0 predates the first archive leaf, so the view of it is anchored on the initial header instead. The
      // genesis prefill is the only state there is at that point.
      const { slot, value } = fixture.meta.genesis.publicData[0];
      const witness = (await snapshot.getPublicDataWitness(BlockNumber.ZERO, slot))!;
      expect(witness.leafPreimage.leaf.slot).toEqual(slot);
      expect(witness.leafPreimage.leaf.value).toEqual(value);
      // Nothing was ever appended to the note hash tree at block 0, so nothing can be proved in it.
      expect(await snapshot.getNoteHashMembershipWitness(BlockNumber.ZERO, Fr.random())).toBeUndefined();
      expect(
        await snapshot.findLeavesIndexes(BlockNumber.ZERO, MerkleTreeId.NULLIFIER_TREE, [
          fixture.meta.genesis.nullifiers[0],
        ]),
      ).toHaveLength(1);
    });

    it('proves a note hash against the note hash tree root', async () => {
      const block = fixture.blocks[1];
      const noteHash = block.body.txEffects[0].noteHashes[0];
      const witness = (await snapshot.getNoteHashMembershipWitness(block.number, noteHash))!;
      await expectMerkleMembership(noteHash, witness, block.header.state.partial.noteHashTree.root);
      expect(await snapshot.getNoteHashMembershipWitness(block.number, Fr.random())).toBeUndefined();
    });

    it('serves witnesses against historical reference blocks', async () => {
      const early = fixture.blocks[0];
      const noteHash = early.body.txEffects[0].noteHashes[0];
      const witness = (await snapshot.getNoteHashMembershipWitness(early.number, noteHash))!;
      await expectMerkleMembership(noteHash, witness, early.header.state.partial.noteHashTree.root);
    });

    it('proves non-inclusion of an absent nullifier', async () => {
      const block = fixture.blocks[2];
      // Above the keys an empty nullifier tree already holds, and not one the fixture's blocks inserted.
      const absent = new Fr(999_983);
      const witness = (await snapshot.getLowNullifierMembershipWitness(block.number, absent))!;
      await verifyNullifierNonMembership(
        absent,
        witness,
        markConstrained(block.header.state.partial.nullifierTree.root, 'test'),
      );
    });

    it('refuses to prove non-inclusion of a nullifier that is present', async () => {
      const block = fixture.blocks[2];
      const present = block.body.txEffects[0].nullifiers[0];
      await expect(snapshot.getLowNullifierMembershipWitness(block.number, present)).rejects.toThrow(
        'already exists in the tree',
      );
    });

    it('proves a public data slot against the public data tree root', async () => {
      const block = fixture.blocks[2];
      const { slot } = fixture.meta.genesis.publicData[0];
      const witness = (await snapshot.getPublicDataWitness(block.number, slot))!;
      expect(witness.leafPreimage.leaf.slot).toEqual(slot);
      await verifyPublicDataMembership(
        witness,
        markConstrained(block.header.state.partial.publicDataTree.root, 'test'),
      );
    });

    it('proves an L1 to L2 message and reports its index', async () => {
      const block = fixture.blocks[1];
      const message = fixture.messages.get(2)![0];
      const [index, path] = (await snapshot.getL1ToL2MessageMembershipWitness(block.number, message))!;
      await verifyL1ToL2MessageMembership(
        message,
        { leafIndex: index, siblingPath: path.toFields() } as never,
        markConstrained(block.header.state.l1ToL2MessageTree.root, 'test'),
      );
      expect(await snapshot.getL1ToL2MessageIndex(message)).toBe(index);
      expect(await snapshot.getL1ToL2MessageIndex(Fr.random())).toBeUndefined();
    });

    it('locates leaves and the block that inserted them', async () => {
      const block = fixture.blocks[1];
      const noteHash = block.body.txEffects[1].noteHashes[0];
      const nullifier = block.body.txEffects[1].nullifiers[0];
      const [noteHit, nullifierHit, miss] = await Promise.all([
        snapshot.findLeavesIndexes(block.number, MerkleTreeId.NOTE_HASH_TREE, [noteHash]),
        snapshot.findLeavesIndexes(block.number, MerkleTreeId.NULLIFIER_TREE, [nullifier]),
        snapshot.findLeavesIndexes(block.number, MerkleTreeId.NOTE_HASH_TREE, [Fr.random()]),
      ]);
      expect(noteHit[0]!.l2BlockNumber).toEqual(block.number);
      expect(noteHit[0]!.l2BlockHash).toEqual(await block.hash());
      expect(nullifierHit[0]!.l2BlockNumber).toEqual(block.number);
      expect(miss[0]).toBeUndefined();
    });

    it('rejects reads above the pinned block', async () => {
      await expect(snapshot.getNoteHashMembershipWitness(BlockNumber(CHECKPOINT_COUNT + 1), Fr.ONE)).rejects.toThrow(
        'above the snapshot',
      );
      await expect(
        snapshot.findLeavesIndexes(BlockNumber(CHECKPOINT_COUNT + 5), MerkleTreeId.NOTE_HASH_TREE, [Fr.ONE]),
      ).rejects.toThrow('above the snapshot');
    });
  });

  describe('L2 to L1 messaging', () => {
    it('groups the epoch messages as checkpoints, blocks, txs and messages', async () => {
      const messages = await snapshot.getL2ToL1Messages(EpochNumber(0));
      expect(messages).toHaveLength(CHECKPOINT_COUNT);
      expect(messages[0]).toHaveLength(1);
      expect(messages[0][0]).toHaveLength(TXS_PER_BLOCK);
    });

    it('builds a witness that matches the captured Outbox root', async () => {
      const txEffect = fixture.blocks[0].body.txEffects[0];
      const message = txEffect.l2ToL1Msgs[0];
      const witness = (await snapshot.getL2ToL1MembershipWitness(txEffect.txHash, message))!;
      expect(witness.epochNumber).toEqual(EpochNumber(0));
      expect(witness.numCheckpointsInEpoch).toBe(CHECKPOINT_COUNT);
      expect(witness.root.isZero()).toBe(false);
    });

    it('has no witness for a tx the snapshot never saw', async () => {
      expect(await snapshot.getL2ToL1MembershipWitness(TxHash.random(), Fr.random())).toBeUndefined();
    });

    it('reads the block bodies of an epoch once for repeated requests', async () => {
      const repeated = await makeTestSnapshot({ checkpointCount: 2 });
      const reader = await SnapshotReader.open({ dataDir: repeated.dataDir });
      const { blocks } = (
        reader as unknown as { dataSource: { stores: { blocks: { getBlocksForCheckpoint(): Promise<unknown> } } } }
      ).dataSource.stores;
      const bodyReads = jest.spyOn(blocks, 'getBlocksForCheckpoint');
      try {
        const txEffect = repeated.blocks[0].body.txEffects[0];
        const [first, second] = await Promise.all([
          reader.getL2ToL1Messages(EpochNumber(0)),
          reader.getL2ToL1Messages(EpochNumber(0)),
        ]);
        expect(second).toEqual(first);
        for (let request = 0; request < 3; request++) {
          expect(await reader.getL2ToL1MembershipWitness(txEffect.txHash, txEffect.l2ToL1Msgs[0])).toBeDefined();
        }
        expect(bodyReads).toHaveBeenCalledTimes(2);
      } finally {
        await reader.close();
        await repeated.cleanup();
      }
    });

    it('keeps a checkpoint that sent no messages in the epoch, so the indexes stay aligned', async () => {
      // The witness helper locates a tx by its checkpoint's place in `getCheckpointsData({ epoch })`. Grouping the
      // epoch's messages by slot instead would drop a checkpoint that sent none and shift every later one.
      const sparse = await makeTestSnapshot({ checkpointCount: 3, emptyCheckpoints: [2] });
      const reader = await SnapshotReader.open({ dataDir: sparse.dataDir });
      try {
        const messages = await reader.getL2ToL1Messages(EpochNumber(0));
        expect(messages).toHaveLength(3);
        expect(messages[1][0].every(tx => tx.length === 0)).toBe(true);

        const txEffect = sparse.blocks[2].body.txEffects[0];
        const witness = (await reader.getL2ToL1MembershipWitness(txEffect.txHash, txEffect.l2ToL1Msgs[0]))!;
        expect(witness.numCheckpointsInEpoch).toBe(3);
        expect(witness.root).toEqual(sparse.outboxRoots[2]);
      } finally {
        await reader.close();
        await sparse.cleanup();
      }
    });
  });

  describe('the aztec release stamp', () => {
    it('names the @aztec-labs/stdlib version the package depends on', async () => {
      // The stores hold aztec's own on-disk formats, so the stamp is what tells a reader it may open them at all.
      const { readFile } = await import('fs/promises');
      const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf-8')) as {
        dependencies: Record<string, string>;
      };
      expect(AZTEC_VERSION).toEqual(manifest.dependencies['@aztec-labs/stdlib']);
    });
  });
});

/** The note hash, archive and L1-to-L2 trees all hash with the plain merkle domain separator. */
async function expectMerkleMembership(
  leaf: Fr,
  witness: { leafIndex: bigint; siblingPath: readonly Fr[] },
  expectedRoot: Fr,
) {
  const { DomainSeparator } = await import('@aztec-labs/constants');
  const { poseidon2HashWithSeparator } = await import('@aztec-labs/foundation/crypto/poseidon');
  let node = leaf;
  let index = witness.leafIndex;
  for (const sibling of witness.siblingPath) {
    const [left, right] = (index & 1n) === 1n ? [sibling, node] : [node, sibling];
    node = await poseidon2HashWithSeparator([left, right], DomainSeparator.MERKLE_HASH);
    index >>= 1n;
  }
  expect(node).toEqual(expectedRoot);
}
