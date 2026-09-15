import { AztecAddress } from '@aztec/aztec.js/addresses';
import { createAztecNodeClient } from '@aztec/aztec.js/node';
import { BlockNumber, CheckpointNumber, EpochNumber } from '@aztec/foundation/branded-types';
import { Fr } from '@aztec/foundation/curves/bn254';
import { type LogResult, Tag } from '@aztec/stdlib/logs';
import { Tx, TxHash } from '@aztec/stdlib/tx';

import { createNodeClient } from '@oxide/oxide-lib/aztec_node_client.js';

import { afterEach, describe, expect, it } from '@jest/globals';

import {
  type CountingNodeServer,
  RATE_LIMIT_MESSAGE,
  maxCallsInAnyMinute,
  startCountingNodeServer,
} from './node_server.js';
import { SimulatedChain } from './simulated_chain.js';

describe('startCountingNodeServer', () => {
  let server: CountingNodeServer | undefined;

  afterEach(async () => {
    await server?.stop();
    server = undefined;
  });

  it('serves the simulated chain to the real node client and records one call per method', async () => {
    const chain = await SimulatedChain.create();
    await chain.advance(3);
    server = await startCountingNodeServer(chain);
    const node = createAztecNodeClient(server.url);

    const tips = await node.getChainTips();
    const blocks = await node.getBlocks(BlockNumber(1), 2, { includeTransactions: true });
    const block = await node.getBlock(BlockNumber(3));

    expect(tips).toEqual(await chain.getChainTips());
    expect(blocks.map(b => b.number)).toEqual([1, 2]);
    expect(block?.hash.toString()).toBe(tips.proposed.hash);
    expect(server.calls.map(call => call.method)).toEqual(['getChainTips', 'getBlocks', 'getBlock']);
    expect(server.calls.every(call => call.at > 0)).toBe(true);
  });

  it('answers every served method through the real client with a schema-valid result', async () => {
    const chain = await SimulatedChain.create();
    await chain.advance(2);
    const block = chain.blockAt(2);
    const effect = block.body.txEffects[0];
    const txHash = TxHash.random();
    chain.addTx(Tx.random({ txHash }), txHash);
    const emitter = await AztecAddress.random();
    const tag = Fr.random();
    const log: LogResult = {
      logData: [tag],
      blockNumber: block.number,
      blockHash: await block.hash(),
      blockTimestamp: 1n,
      txHash,
      txIndexWithinBlock: 0,
      logIndexWithinTx: 0,
    };
    chain.addPublicLog(emitter, tag, log);
    server = await startCountingNodeServer(chain);
    const node = createAztecNodeClient(server.url);

    expect(await node.isReady()).toBe(true);
    expect((await node.getNodeInfo()).l1ChainId).toBe(31337);
    expect(await node.getBlockNumber('proven')).toBe(0);
    expect((await node.getBlockData({ archive: block.archive.root }))?.checkpointNumber).toBe(2);
    expect((await node.getCheckpoints(CheckpointNumber(1), 5, { includeBlocks: true })).length).toBe(2);
    expect(await node.getTxByHash(txHash)).toBeDefined();
    expect((await node.getTxEffect(effect.txHash))?.l2BlockNumber).toBe(2);
    const [logs] = await node.getPublicLogsByTags({ contractAddress: emitter, tags: [new Tag(tag)] });
    expect(logs.map(l => l.txHash.toString())).toEqual([txHash.toString()]);
    expect((await node.getL2ToL1MembershipWitness(effect.txHash, Fr.random()))?.epochNumber).toBe(EpochNumber(1));
    expect(await node.getBlockHashMembershipWitness(BlockNumber(2), await block.hash())).toBeDefined();
    expect(await node.getPublicDataWitness(BlockNumber(2), Fr.random())).toBeDefined();
  });

  it('pages public logs by cursor and filters by emitter', async () => {
    const chain = await SimulatedChain.create();
    await chain.advance(1);
    const block = chain.blockAt(1);
    const emitter = await AztecAddress.random();
    const tag = Fr.random();
    for (let i = 0; i < 25; i++) {
      chain.addPublicLog(i === 24 ? await AztecAddress.random() : emitter, tag, {
        logData: [tag],
        blockNumber: block.number,
        blockHash: await block.hash(),
        blockTimestamp: 1n,
        txHash: TxHash.random(),
        txIndexWithinBlock: i,
        logIndexWithinTx: 0,
      });
    }
    server = await startCountingNodeServer(chain);
    const node = createAztecNodeClient(server.url);
    const [first] = await node.getPublicLogsByTags({ contractAddress: emitter, tags: [new Tag(tag)] });
    expect(first.length).toBe(20);
    const last = first[first.length - 1];
    const [second] = await node.getPublicLogsByTags({
      contractAddress: emitter,
      tags: [
        {
          tag: new Tag(tag),
          afterLog: {
            blockNumber: last.blockNumber,
            txIndexWithinBlock: last.txIndexWithinBlock,
            logIndexWithinTx: last.logIndexWithinTx,
          } as never,
        },
      ],
    });
    expect(second.map(l => l.txIndexWithinBlock)).toEqual([20, 21, 22, 23]);
  });

  it('records one call per element of an array body', async () => {
    const chain = await SimulatedChain.create();
    server = await startCountingNodeServer(chain);
    const body = [
      { jsonrpc: '2.0', id: 1, method: 'aztec_getBlockNumber', params: [] },
      { jsonrpc: '2.0', id: 2, method: 'aztec_getChainTips', params: [] },
    ];
    const response = await fetch(server.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    expect(server.calls.map(call => call.method)).toEqual(['getBlockNumber', 'getChainTips']);
  });

  it('answers HTTP 429 with the node rate limit message when the policy says so', async () => {
    const chain = await SimulatedChain.create();
    server = await startCountingNodeServer(chain, {
      fault: request => (request.methods.includes('getBlockNumber') ? 'rate-limit' : 'ok'),
    });
    const node = createAztecNodeClient(server.url);

    await expect(node.getBlockNumber()).rejects.toThrow(new RegExp(`429.*${RATE_LIMIT_MESSAGE}`));
    expect(await node.getChainTips()).toEqual(await chain.getChainTips());
    expect(server.calls.map(call => call.method)).toEqual(['getBlockNumber', 'getChainTips']);
  });

  it('does not dispatch a rejected request to the chain', async () => {
    const chain = await SimulatedChain.create();
    await chain.advance(3);
    server = await startCountingNodeServer(chain, { fault: () => 'rate-limit' });
    const node = createAztecNodeClient(server.url);
    await expect(node.getBlocks(BlockNumber(1), 3)).rejects.toThrow(/429/);
    expect(chain.servedTip).toBe(0);
    expect(server.calls.map(call => call.method)).toEqual(['getBlocks']);
  });

  it('answers HTTP 500 when the policy says server-error', async () => {
    const chain = await SimulatedChain.create();
    server = await startCountingNodeServer(chain, { fault: request => (request.index === 0 ? 'server-error' : 'ok') });
    const response = await fetch(server.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'aztec_getBlockNumber', params: [] }),
    });
    expect(response.status).toBe(500);
    expect(await createAztecNodeClient(server.url).getBlockNumber()).toBe(0);
  });

  it('answers a JSON-RPC parse error for a malformed body', async () => {
    const chain = await SimulatedChain.create();
    server = await startCountingNodeServer(chain);
    const response = await fetch(server.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{',
    });
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: { code: number } }).error.code).toBe(-32700);
    expect(server.calls).toEqual([]);
  });

  it('sees five wire attempts for one keyed call under a sustained 429', async () => {
    const chain = await SimulatedChain.create();
    server = await startCountingNodeServer(chain, { fault: () => 'rate-limit' });
    const node = createNodeClient({ url: server.url, apiKey: 'diagnostics' });
    await expect(node.getBlockNumber()).rejects.toThrow(/429/);
    expect(server.calls.map(call => call.method)).toEqual(Array(5).fill('getBlockNumber'));
  }, 20_000);

  it('delays every answer by the configured latency', async () => {
    const chain = await SimulatedChain.create();
    server = await startCountingNodeServer(chain, { latencyMs: 60 });
    const node = createAztecNodeClient(server.url);
    const started = Date.now();
    await node.getBlockNumber();
    expect(Date.now() - started).toBeGreaterThanOrEqual(55);
  });

  describe('maxCallsInAnyMinute', () => {
    it('counts a burst that straddles an off-grid boundary in one window', () => {
      const calls = [0, 500, 59_900, 60_400, 60_499, 120_000, 120_500].map(at => ({ method: 'm', at }));
      expect(maxCallsInAnyMinute(calls)).toBe(4);
      expect(maxCallsInAnyMinute([])).toBe(0);
      expect(maxCallsInAnyMinute([{ method: 'm', at: 5 }])).toBe(1);
    });
  });
});
