import { CONTRACT_CLASS_LOG_SIZE_IN_FIELDS, CONTRACT_CLASS_PUBLISHED_MAGIC_VALUE } from '@aztec-labs/constants';
import { BlockNumber, CheckpointNumber, EpochNumber } from '@aztec-labs/foundation/branded-types';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { type Logger, createLogger } from '@aztec-labs/foundation/log';
import { CONTRACT_INSTANCE_PUBLISHED_EVENT_TAG, ProtocolContractAddress } from '@aztec-labs/protocol-contracts';
import { bufferAsFields } from '@aztec-labs/stdlib/abi';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { ContractClassLog, ContractClassLogFields, PrivateLog, SiloedTag } from '@aztec-labs/stdlib/logs';
import { makeContractClassPublic, makeContractInstanceFromClassId } from '@aztec-labs/stdlib/testing';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

import { type CaptureSources, type SnapshotSourceNode, captureSnapshot, genesisFromConfig } from './capture.js';
import { openSnapshotDatabase } from './snapshot_database.js';
import { SnapshotReader } from './snapshot_reader.js';
import {
  INBOX_MESSAGE_L1_BLOCK_OFFSET,
  type TestSnapshot,
  makeTestSnapshot,
  outboxRoots,
} from './test/test_snapshot.js';
import { createTestCaptureSources } from './test/test_source_node.js';

const CHECKPOINT_COUNT = 3;

/**
 * A source node with some of its reads replaced. The node is a class instance, so the overrides go in front of it
 * rather than over a copy of it: spreading an instance would drop every method it keeps on its prototype.
 */
function overrideNode(node: SnapshotSourceNode, overrides: Partial<SnapshotSourceNode>): SnapshotSourceNode {
  return new Proxy(node, {
    get: (target, property, receiver) => {
      const override = Reflect.get(overrides, property);
      if (override !== undefined) {
        return override;
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

describe('captureSnapshot', () => {
  let fixture: TestSnapshot;
  let sources: Awaited<ReturnType<typeof createTestCaptureSources>>;
  let dataDir: string;

  beforeAll(async () => {
    fixture = await makeTestSnapshot({ checkpointCount: CHECKPOINT_COUNT });
    sources = await createTestCaptureSources(fixture);
  });

  afterAll(async () => {
    await sources?.close();
    await fixture?.cleanup();
  });

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'snapshot-service-capture-'));
  });

  afterEach(async () => {
    await rm(dataDir, { recursive: true, force: true });
  });

  it('writes a snapshot a reader can serve', async () => {
    const meta = await captureSnapshot(sources, { dataDir });
    expect(meta.complete).toBe(true);
    expect(meta.pinnedBlockNumber).toEqual(BlockNumber(CHECKPOINT_COUNT));
    expect(meta.pinnedCheckpointNumber).toEqual(CheckpointNumber(CHECKPOINT_COUNT));

    const snapshot = await SnapshotReader.open({ dataDir });
    try {
      const block = fixture.blocks[1];
      expect((await snapshot.getBlock(block.number))!.hash).toEqual(await block.hash());
      expect(await snapshot.getBlockNumber()).toEqual(BlockNumber(CHECKPOINT_COUNT));
      // The witness reads prove the trees were rebuilt from the capture and match every block header.
      const noteHash = block.body.txEffects[0].noteHashes[0];
      expect(await snapshot.getNoteHashMembershipWitness(block.number, noteHash)).toBeDefined();
      expect(await snapshot.getL1ToL2MessageIndex(fixture.messages.get(2)![0])).toEqual(2n);
      expect(await snapshot.getL2ToL1Messages(EpochNumber(0))).toHaveLength(CHECKPOINT_COUNT);
    } finally {
      await snapshot.close();
    }
  });

  it('indexes published contract classes and instances from captured logs', async () => {
    const contractClass = await makeContractClassPublic(42);
    const instance = await makeContractInstanceFromClassId(contractClass.id, 43);
    const fields = [
      CONTRACT_INSTANCE_PUBLISHED_EVENT_TAG,
      instance.address.toField(),
      new Fr(instance.version),
      instance.salt,
      instance.originalContractClassId,
      instance.initializationHash,
      instance.immutablesHash,
      ...instance.publicKeys.toFields(),
      instance.deployer.toField(),
    ];
    const effect = fixture.blocks[0].body.txEffects[0];
    effect.privateLogs.push(PrivateLog.fromBlobFields(fields.length, fields));
    const classFields = [
      new Fr(CONTRACT_CLASS_PUBLISHED_MAGIC_VALUE),
      contractClass.id,
      new Fr(contractClass.version),
      contractClass.artifactHash,
      contractClass.privateFunctionsRoot,
      ...bufferAsFields(contractClass.packedBytecode, CONTRACT_CLASS_LOG_SIZE_IN_FIELDS - 5),
    ];
    effect.contractClassLogs.push(
      new ContractClassLog(
        ProtocolContractAddress.ContractClassRegistry,
        new ContractClassLogFields(classFields),
        classFields.length,
      ),
    );
    await captureSnapshot(sources, { dataDir });
    const snapshot = await SnapshotReader.open({ dataDir });
    try {
      expect(await snapshot.getContractClass(contractClass.id)).toEqual(expect.objectContaining(contractClass));
      expect(await snapshot.getContract(instance.address)).toEqual(instance);
    } finally {
      await snapshot.close();
    }
  });

  it('preserves a legacy capture when a recapture needs contract indexes', async () => {
    await captureSnapshot(sources, { dataDir });
    const database = await openSnapshotDatabase({ dataDir });
    const meta = await database.meta.require();
    delete meta.contractDataCaptured;
    await database.meta.set(meta);
    await database.close();
    await expect(captureSnapshot(sources, { dataDir })).rejects.toThrow('empty directory');
    const snapshot = await SnapshotReader.open({ dataDir });
    try {
      expect(await snapshot.getBlockNumber()).toEqual(meta.pinnedBlockNumber);
      expect(() => snapshot.getContractClass(Fr.ONE)).toThrow('contract indexes');
    } finally {
      await snapshot.close();
    }
  });

  it('discovers the genesis prefill the chain started from', async () => {
    const meta = await captureSnapshot(sources, { dataDir });
    expect(meta.genesis.nullifiers).toEqual(fixture.meta.genesis.nullifiers);
    expect(meta.genesis.publicData).toEqual(fixture.meta.genesis.publicData);
    expect(meta.genesisBlockHash).toEqual(fixture.meta.genesisBlockHash);
    expect(meta.genesisArchiveRoot).toEqual(fixture.meta.genesisArchiveRoot);
  });

  it('is idempotent: a rerun changes nothing', async () => {
    const first = await captureSnapshot(sources, { dataDir });
    const second = await captureSnapshot(sources, { dataDir });
    expect(second).toEqual(first);

    const snapshot = await SnapshotReader.open({ dataDir });
    try {
      // A message written twice would break the tree, so the count is the strongest single check of a clean rerun.
      expect(await snapshot.getL1ToL2MessageIndex(fixture.messages.get(3)![1])).toEqual(5n);
      expect(await snapshot.getBlocks(BlockNumber(1), 10)).toHaveLength(CHECKPOINT_COUNT);
    } finally {
      await snapshot.close();
    }
  });

  it('continues a capture that stopped part way', async () => {
    const partial = await captureSnapshot(sources, { dataDir, pinnedBlockNumber: BlockNumber(1) });
    expect(partial.pinnedCheckpointNumber).toEqual(CheckpointNumber(1));

    const full = await captureSnapshot(sources, { dataDir });
    expect(full.pinnedBlockNumber).toEqual(BlockNumber(CHECKPOINT_COUNT));

    // The rerun's Inbox scan starts at the L1 block of the last message the first run stored, not at the L1 start
    // block: an interrupted capture of a long chain must not scan all of L1 again. The first run stored the whole
    // Inbox log up to the L1 head, so that is the L1 block of the last message.
    expect(sources.inboxCalls.at(-1)).toEqual({
      fromL1Block: BigInt(INBOX_MESSAGE_L1_BLOCK_OFFSET + CHECKPOINT_COUNT),
      toL1Block: BigInt(INBOX_MESSAGE_L1_BLOCK_OFFSET + CHECKPOINT_COUNT),
    });

    const snapshot = await SnapshotReader.open({ dataDir });
    try {
      expect(await snapshot.getBlocks(BlockNumber(1), 10)).toHaveLength(CHECKPOINT_COUNT);
      const block = fixture.blocks[CHECKPOINT_COUNT - 1];
      expect(
        await snapshot.getNoteHashMembershipWitness(block.number, block.body.txEffects[0].noteHashes[0]),
      ).toBeDefined();
    } finally {
      await snapshot.close();
    }
  });

  it('refuses to capture a lower pin over a higher one', async () => {
    await captureSnapshot(sources, { dataDir });
    await expect(captureSnapshot(sources, { dataDir, pinnedBlockNumber: BlockNumber(1) })).rejects.toThrow(
      'Capture into an empty directory',
    );
  });

  it('lowers a pin inside a checkpoint to the last block of the checkpoint before it', async () => {
    // The fixture puts two blocks in every checkpoint, so block 3 is the middle of checkpoint 2.
    const wide = await makeTestSnapshot({ checkpointCount: 2, blocksPerCheckpoint: 2 });
    const wideSources = await createTestCaptureSources(wide);
    try {
      const meta = await captureSnapshot(wideSources, { dataDir, pinnedBlockNumber: BlockNumber(3) });
      expect(meta.pinnedBlockNumber).toEqual(BlockNumber(2));
      expect(meta.pinnedCheckpointNumber).toEqual(CheckpointNumber(1));
    } finally {
      await wideSources.close();
      await wide.cleanup();
    }
  });

  it('refuses a pin of zero for asking for the genesis block, not for an unproven chain', async () => {
    await expect(captureSnapshot(sources, { dataDir, pinnedBlockNumber: BlockNumber.ZERO })).rejects.toThrow(
      'a capture starts at block 1',
    );
  });

  it('refuses a node that answers a checkpoint request with a later checkpoint', async () => {
    // A store answers from the checkpoint asked for and stops at the first gap. A node that filters on `>= from`
    // instead skips the gap, and the pin would be derived from a checkpoint nobody asked about.
    const skipping: CaptureSources = {
      ...sources,
      node: overrideNode(sources.node, {
        getCheckpointsData: query =>
          sources.node.getCheckpointsData(
            'from' in query ? { ...query, from: CheckpointNumber(Number(query.from) + 1) } : query,
          ),
      }),
    };
    await expect(captureSnapshot(skipping, { dataDir, pinnedBlockNumber: BlockNumber(1) })).rejects.toThrow(
      'Node answered a request for checkpoint 1 with checkpoint 2',
    );
  });

  it('discovers a genesis prefill that sits on the filler boundary', async () => {
    // The empty indexed trees hold the keys 0 to 127, so 128 is the first key a chain can prefill. A boundary that
    // was off by one would either lose this leaf or record a filler key as though the chain had put it there.
    const boundary = await makeTestSnapshot({
      checkpointCount: 1,
      genesis: {
        nullifiers: [new Fr(128), new Fr(129)],
        publicData: [{ slot: new Fr(128), value: new Fr(42) }],
        timestamp: 0n,
      },
    });
    const boundarySources = await createTestCaptureSources(boundary);
    try {
      const meta = await captureSnapshot(boundarySources, { dataDir });
      expect(meta.genesis.nullifiers).toEqual([new Fr(128), new Fr(129)]);
      expect(meta.genesis.publicData).toEqual([{ slot: new Fr(128), value: new Fr(42) }]);
      expect(meta.genesisBlockHash).toEqual(boundary.meta.genesisBlockHash);
    } finally {
      await boundarySources.close();
      await boundary.cleanup();
    }
  });

  describe('with a genesis prefill from config', () => {
    let configFixture: TestSnapshot;
    let configSources: Awaited<ReturnType<typeof createTestCaptureSources>>;
    let prefunded: AztecAddress;

    beforeAll(async () => {
      // A network built the way the node builds one: protocol contract nullifiers plus one prefunded account.
      prefunded = await AztecAddress.random();
      configFixture = await makeTestSnapshot({
        checkpointCount: 1,
        genesis: await genesisFromConfig([prefunded], 0n),
      });
      configSources = await createTestCaptureSources(configFixture);
    });

    afterAll(async () => {
      await configSources?.close();
      await configFixture?.cleanup();
    });

    it('builds the prefill the walk discovers', async () => {
      const walked = await captureSnapshot(configSources, { dataDir });
      expect(await genesisFromConfig([prefunded], 0n)).toEqual(walked.genesis);
      expect(walked.genesis.nullifiers.length).toBeGreaterThan(0);
      expect(walked.genesis.publicData).toHaveLength(1);
    });

    it('captures without reads at block 0', async () => {
      // What a pruned node does: it holds no world state at block 0.
      const pruned: CaptureSources = {
        ...configSources,
        node: overrideNode(configSources.node, {
          getNullifierMembershipWitness: () => Promise.reject(new Error('pruned')),
          getPublicDataWitness: () => Promise.reject(new Error('pruned')),
        }),
      };
      const genesis = await genesisFromConfig([prefunded], 0n);
      const meta = await captureSnapshot(pruned, { dataDir, genesis });
      expect(meta.complete).toBe(true);
      expect(meta.genesis).toEqual(genesis);
    });

    it('refuses a prefill that misses a prefunded account', async () => {
      const genesis = await genesisFromConfig([], 0n);
      await expect(captureSnapshot(configSources, { dataDir, genesis })).rejects.toThrow(
        'The network prefunded accounts or public data that the prefill does not hold',
      );
    });
  });

  it('repairs a directory whose checkpoints were stored without their logs', async () => {
    // What a crash between the two writes used to leave behind. The blocks are all there, so the old resume check
    // reported the capture complete and note discovery answered nothing at all.
    const database = await openSnapshotDatabase({ dataDir, genesisBlockHash: fixture.meta.genesisBlockHash });
    await database.meta.set({ ...fixture.meta, complete: false });
    await database.stores.blocks.addCheckpoints(fixture.checkpoints);
    await database.close();

    const meta = await captureSnapshot(sources, { dataDir });
    expect(meta.complete).toBe(true);

    const snapshot = await SnapshotReader.open({ dataDir });
    try {
      for (const block of fixture.blocks) {
        const tag = new SiloedTag(block.body.txEffects[0].privateLogs[0].fields[0]);
        const [found] = await snapshot.getPrivateLogsByTags({ tags: [tag] });
        expect(found.map(log => log.blockNumber)).toEqual([block.number]);
      }
    } finally {
      await snapshot.close();
    }
  });

  it('leaves a complete snapshot servable when a rerun fails part way', async () => {
    // After a freeze the sources a rerun reads may be gone. A rerun that adds nothing must not be what takes the
    // last good artifact out of service.
    await captureSnapshot(sources, { dataDir });
    const unreachable = { ...sources, outbox: { getRoots: () => Promise.reject(new Error('L1 RPC is gone')) } };
    await expect(captureSnapshot(unreachable, { dataDir })).rejects.toThrow('L1 RPC is gone');

    const database = await openSnapshotDatabase({ dataDir, genesisBlockHash: fixture.meta.genesisBlockHash });
    expect((await database.meta.get())!.complete).toBe(true);
    await database.close();

    const snapshot = await SnapshotReader.open({ dataDir });
    try {
      expect(await snapshot.getBlockNumber()).toEqual(BlockNumber(CHECKPOINT_COUNT));
    } finally {
      await snapshot.close();
    }
  });

  it('reads the Outbox roots again for the epoch a previous run stopped inside', async () => {
    // The first run pins inside epoch 0 and records the root that covers its one checkpoint. Extending the pin adds
    // checkpoints to the same epoch, and that root covers none of them, so it has to be read again.
    const partial = outboxRoots(fixture.blocks.slice(0, 1), fixture.checkpoints.slice(0, 1));
    let roots = partial;
    const shifting = { ...sources, outbox: { getRoots: () => Promise.resolve(roots) } };

    await captureSnapshot(shifting, { dataDir, pinnedBlockNumber: BlockNumber(1) });
    roots = fixture.outboxRoots;
    await captureSnapshot(shifting, { dataDir });

    const snapshot = await SnapshotReader.open({ dataDir });
    try {
      const txEffect = fixture.blocks[CHECKPOINT_COUNT - 1].body.txEffects[0];
      const witness = (await snapshot.getL2ToL1MembershipWitness(txEffect.txHash, txEffect.l2ToL1Msgs[0]))!;
      expect(witness.numCheckpointsInEpoch).toBe(CHECKPOINT_COUNT);
      expect(witness.epochNumber).toEqual(EpochNumber(0));
    } finally {
      await snapshot.close();
    }
  });

  it('warns when no Outbox root covers the last captured checkpoint of an epoch', async () => {
    // What a freeze part way through an epoch leaves: the epoch was proven only as far as its first checkpoint, so
    // no root reaches the checkpoints after it.
    const partial = outboxRoots(fixture.blocks.slice(0, 1), fixture.checkpoints.slice(0, 1));
    const logger: Logger = createLogger('snapshot-service:test');
    const warn = jest.spyOn(logger, 'warn');

    await captureSnapshot({ ...sources, outbox: { getRoots: () => Promise.resolve(partial) } }, { dataDir, logger });

    const warnings = warn.mock.calls.map(call => String(call[0]));
    expect(warnings.some(message => message.includes('no root covering checkpoint 3'))).toBe(true);
    expect(warnings.some(message => message.includes('last of epoch 0'))).toBe(true);
  });
});
