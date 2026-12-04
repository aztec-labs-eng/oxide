import { BlockNumber, CheckpointNumber, EpochNumber, SlotNumber } from '@aztec-labs/foundation/branded-types';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { SiloedTag } from '@aztec-labs/stdlib/logs';
import { MerkleTreeId } from '@aztec-labs/stdlib/trees';
import { TxHash, TxStatus } from '@aztec-labs/stdlib/tx';

import type { ChainDataSource } from '@oxide/oxide-client/chain_data_source.js';

import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import http from 'http';

import { SnapshotReader } from './snapshot_reader.js';
import { type SnapshotServer, SnapshotServiceApiSchema, startSnapshotServer } from './snapshot_server.js';
import { type SnapshotService, createSnapshotClient } from './snapshot_service.js';
import { type TestSnapshot, makeTestSnapshot } from './test/test_snapshot.js';

/**
 * A snapshot stands in wherever the oxide flows take a chain data source, which is what makes the whole package
 * worth having. The compiler is what checks it: if a method of `ChainDataSource` left the snapshot subset, or its
 * signature drifted, this line stops compiling.
 */
const _servesTheOxideFlows: ChainDataSource = {} as SnapshotService;

/** One call, made twice: once over the wire and once in process. */
interface WireCase {
  method: keyof SnapshotService;
  /** Named so a failure says which call disagreed rather than which index. */
  name: string;
  args: unknown[];
}

describe('startSnapshotServer', () => {
  let fixture: TestSnapshot;
  let snapshot: SnapshotReader;
  let server: SnapshotServer;
  let client: SnapshotService;
  let cases: WireCase[];

  beforeAll(async () => {
    fixture = await makeTestSnapshot({ checkpointCount: 2 });
    snapshot = await SnapshotReader.open({ dataDir: fixture.dataDir });
    server = await startSnapshotServer(snapshot);
    client = createSnapshotClient(server.url);
    cases = await makeWireCases(fixture);
  });

  afterAll(async () => {
    await server?.stop();
    await snapshot?.close();
    await fixture?.cleanup();
  });

  it('serves the chain reads over the node protocol', async () => {
    const block = fixture.blocks[1];
    expect(await client.getBlockNumber()).toEqual(fixture.meta.pinnedBlockNumber);
    expect((await client.getBlock(block.number))!.hash).toEqual(await block.hash());
    expect((await client.getBlock(block.number, { includeTransactions: true }))!.body.txEffects).toHaveLength(
      block.body.txEffects.length,
    );
    expect(await client.getCurrentMinFees()).toEqual(fixture.blocks.at(-1)!.header.globalVariables.gasFees);
    expect((await client.getNodeInfo()).l1ChainId).toEqual(fixture.meta.nodeInfo.l1ChainId);
  });

  it('serves the witness reads over the node protocol', async () => {
    const block = fixture.blocks[1];
    const noteHash = block.body.txEffects[0].noteHashes[0];
    expect(await client.getNoteHashMembershipWitness(block.number, noteHash)).toBeDefined();
    const [found] = await client.findLeavesIndexes(block.number, MerkleTreeId.NOTE_HASH_TREE, [noteHash]);
    expect(found!.l2BlockNumber).toEqual(block.number);
    expect(await client.getL1ToL2MessageIndex(fixture.messages.get(2)![0])).toBe(2n);
    expect(await client.getL2ToL1Messages(EpochNumber(0))).toHaveLength(2);
  });

  it('reports an unknown tx dropped across the wire', async () => {
    const receipt = await client.getTxReceipt(TxHash.random());
    expect(receipt.status).toBe(TxStatus.DROPPED);
  });

  it('rejects a read above the pinned block', async () => {
    await expect(
      client.getNoteHashMembershipWitness(BlockNumber(Number(fixture.meta.pinnedBlockNumber) + 1), Fr.ONE),
    ).rejects.toThrow('above the snapshot');
  });

  it('serves an archive witness at the archive of the pinned tip, and accepts only an archive selector', async () => {
    const tip = fixture.blocks[fixture.blocks.length - 1];
    const target = fixture.blocks[0];
    const witness = await client.getBlockHashMembershipWitnessAtArchive(
      { archive: tip.archive.root },
      await target.hash(),
    );
    expect(witness!.leafIndex).toBe(BigInt(target.number));
    const withNumber = { archive: tip.archive.root, number: tip.number } as unknown as { archive: Fr };
    await expect(client.getBlockHashMembershipWitnessAtArchive(withNumber, await target.hash())).rejects.toThrow();
  });

  it('answers a method outside the snapshot subset with a method-not-found error', async () => {
    const response = await fetch(`${server.url}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'aztec_sendTx', params: [] }),
    });
    expect(((await response.json()) as { error: { message: string } }).error.message).toMatch(/not found/i);
  });

  it.each([
    ['POST', '/not-a-route'],
    ['PUT', '/'],
    ['OPTIONS', '/'],
  ])('answers 404 to %s %s and closes the connection before the request body ends', async (method, path) => {
    const request = http.request(`${server.url}${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'transfer-encoding': 'chunked' },
    });
    request.on('error', () => {});
    let status: number | undefined;
    request.on('response', response => (status = response.resume().statusCode));
    const closed = new Promise<void>(resolve => request.on('socket', socket => socket.on('close', () => resolve())));
    request.write('{"jsonrpc":"2.0","id":1,"method":"aztec_getBlockNumber","params":');
    let timer: NodeJS.Timeout | undefined;
    const bodyStillOpen = new Promise<string>(resolve => (timer = setTimeout(() => resolve('still open'), 2_000)));
    try {
      expect(await Promise.race([closed, bodyStillOpen])).toBeUndefined();
      expect(status).toBe(404);
    } finally {
      clearTimeout(timer);
      request.destroy();
    }
  });

  it('serves the status route and the preflight', async () => {
    expect((await fetch(`${server.url}/status`)).status).toBe(200);
    expect((await fetch(`${server.url}/status`, { method: 'HEAD' })).status).toBe(200);
    const preflight = await fetch(server.url, {
      method: 'OPTIONS',
      headers: { origin: 'https://wallet.example', 'access-control-request-method': 'POST' },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe('*');
  });

  describe('the wire format carries every answer unchanged', () => {
    it('covers every method the server registers', () => {
      // A method added to `SnapshotService` and left out of the cases below would otherwise be served untested, and
      // a schema that drops a field of it would only be found by whoever depends on that field.
      const covered = new Set(cases.map(wireCase => wireCase.method));
      expect(Object.keys(SnapshotServiceApiSchema).filter(method => !covered.has(method as never))).toEqual([]);
    });

    it('answers the same in process and over JSON-RPC', async () => {
      for (const { method, name, args } of cases) {
        const call = (service: SnapshotService) =>
          (service[method] as (...params: unknown[]) => Promise<unknown>).apply(service, args);
        const [overTheWire, inProcess] = await Promise.all([call(client), call(snapshot)]);
        expect({ name, value: withoutMemos(overTheWire) }).toEqual({ name, value: withoutMemos(inProcess) });
      }
    });
  });
});

/**
 * Clears the memoized values aztec's structs keep beside their fields, such as a header's cached hash. Whether one
 * is filled in depends on what happened to touch the object, not on what the answer says, and a client that parsed
 * a header fills in a different set from a reader that read one. The classes and every real field are left as they
 * are, so the comparison still fails if the wire format changed any of them.
 */
function withoutMemos<T>(value: T, seen = new Set<unknown>()): T {
  if (value === null || typeof value !== 'object' || seen.has(value)) {
    return value;
  }
  seen.add(value);
  for (const key of Object.keys(value)) {
    if (key.startsWith('_cached')) {
      (value as Record<string, unknown>)[key] = undefined;
    } else {
      withoutMemos((value as Record<string, unknown>)[key], seen);
    }
  }
  return value;
}

/**
 * One call per method, chosen so the answer is a value rather than `undefined` wherever a value exists: an absent
 * answer is the same on both sides no matter what the schema does to it, so it proves nothing about the wire format.
 */
async function makeWireCases(fixture: TestSnapshot): Promise<WireCase[]> {
  const block = fixture.blocks[1];
  const earlier = fixture.blocks[0];
  const txEffect = block.body.txEffects[0];
  const tag = new SiloedTag(txEffect.privateLogs[0].fields[0]);
  const message = fixture.messages.get(2)![0];
  const { slot } = fixture.meta.genesis.publicData[0];

  return [
    { method: 'getNodeInfo', name: 'node info', args: [] },
    { method: 'getL1ContractAddresses', name: 'L1 contract addresses', args: [] },
    { method: 'getChainTips', name: 'chain tips', args: [] },
    { method: 'getCurrentMinFees', name: 'frozen fee defaults', args: [] },
    { method: 'getContract', name: 'absent contract instance', args: [await AztecAddress.random(), block.number] },
    { method: 'getContractClass', name: 'absent contract class', args: [Fr.random()] },
    {
      method: 'getPublicStorageAt',
      name: 'unwritten public storage',
      args: [block.number, await AztecAddress.random(), Fr.ONE],
    },
    {
      method: 'getNullifierMembershipWitness',
      name: 'nullifier membership',
      args: [block.number, txEffect.nullifiers[0]],
    },
    {
      method: 'getPublicLogsByTags',
      name: 'absent public logs',
      args: [{ contractAddress: await AztecAddress.random(), tags: [tag] }],
    },
    { method: 'getBlockNumber', name: 'proposed block number', args: [] },
    { method: 'getBlockNumber', name: 'checkpointed block number', args: ['checkpointed'] },
    { method: 'getBlock', name: 'block metadata', args: [block.number] },
    { method: 'getBlock', name: 'block with body', args: [block.number, { includeTransactions: true }] },
    {
      method: 'getBlock',
      name: 'block with L1 publish info and attestations',
      args: [block.number, { includeL1PublishInfo: true, includeAttestations: true }],
    },
    // The wire form of a tag is the bare string; the object form carries only the tags a chain resolves directly.
    { method: 'getBlock', name: 'block at the latest tag', args: ['latest'] },
    { method: 'getBlock', name: 'block at the proven tag', args: [{ tag: 'proven' }] },
    { method: 'getBlockData', name: 'block data by hash', args: [{ hash: await block.hash() }] },
    { method: 'getBlockData', name: 'genesis block data', args: [BlockNumber.ZERO] },
    { method: 'getBlocks', name: 'blocks with bodies', args: [BlockNumber(1), 10, { includeTransactions: true }] },
    {
      method: 'getBlocks',
      name: 'blocks with checkpoint context',
      args: [BlockNumber(1), 10, { includeL1PublishInfo: true, includeAttestations: true }],
    },
    { method: 'getCheckpointsData', name: 'checkpoints by range', args: [{ from: CheckpointNumber(1), limit: 10 }] },
    { method: 'getCheckpointsData', name: 'checkpoints by epoch', args: [{ epoch: EpochNumber(0) }] },
    {
      method: 'getCheckpointsData',
      name: 'checkpoints anchored at a slot, in reverse',
      args: [{ fromSlot: SlotNumber(Number(block.header.globalVariables.slotNumber)), limit: 10, reverse: true }],
    },
    { method: 'getTxEffect', name: 'indexed tx effect', args: [txEffect.txHash] },
    { method: 'getTxReceipt', name: 'mined tx receipt', args: [txEffect.txHash] },
    {
      method: 'getTxReceipt',
      name: 'mined tx receipt with effect',
      args: [txEffect.txHash, { includeTxEffect: true }],
    },
    { method: 'getTxReceipt', name: 'dropped tx receipt', args: [TxHash.random()] },
    { method: 'getPrivateLogsByTags', name: 'private logs by tag', args: [{ tags: [tag] }] },
    {
      method: 'getPrivateLogsByTags',
      name: 'private logs with tx effects attached',
      args: [{ tags: [tag], includeEffects: true }],
    },
    {
      method: 'getBlockHashMembershipWitness',
      name: 'archive membership witness',
      args: [block.number, await earlier.hash()],
    },
    {
      method: 'getBlockHashMembershipWitnessAtArchive',
      name: 'archive membership witness at an exact archive root',
      args: [{ archive: fixture.blocks[fixture.blocks.length - 1].archive.root }, await earlier.hash()],
    },
    { method: 'getPublicDataWitness', name: 'public data witness', args: [block.number, slot] },
    {
      method: 'getNoteHashMembershipWitness',
      name: 'note hash membership witness',
      args: [block.number, txEffect.noteHashes[0]],
    },
    {
      method: 'getLowNullifierMembershipWitness',
      name: 'low nullifier membership witness',
      args: [block.number, new Fr(999_983)],
    },
    {
      method: 'getL1ToL2MessageMembershipWitness',
      name: 'L1 to L2 message membership witness',
      args: [block.number, message],
    },
    { method: 'getL1ToL2MessageIndex', name: 'L1 to L2 message index', args: [message] },
    { method: 'getL2ToL1Messages', name: 'L2 to L1 messages of an epoch', args: [EpochNumber(0)] },
    {
      method: 'getL2ToL1MembershipWitness',
      name: 'L2 to L1 membership witness',
      args: [txEffect.txHash, txEffect.l2ToL1Msgs[0]],
    },
    {
      method: 'findLeavesIndexes',
      name: 'leaf indexes, found and missing',
      args: [block.number, MerkleTreeId.NOTE_HASH_TREE, [txEffect.noteHashes[0], Fr.random()]],
    },
  ];
}
