import { BlockNumber, CheckpointNumber } from '@aztec/foundation/branded-types';
import { promiseWithResolvers } from '@aztec/foundation/promise';
import type { AztecNode } from '@aztec/stdlib/interfaces/client';

import { describe, expect, it } from '@jest/globals';

import { coalesceNodeReads } from './coalesced_node_reads.js';

type Gate = { promise: Promise<unknown>; resolve: (value: unknown) => void; reject: (reason: unknown) => void };

class FakeNode {
  readonly #label = 'private';
  readonly calls: Record<string, number> = {};
  get label(): string {
    return this.#label;
  }
  readonly gates: Gate[] = [];
  private count(method: string) {
    this.calls[method] = (this.calls[method] ?? 0) + 1;
  }
  private gated(method: string, value: unknown): Promise<unknown> {
    this.count(method);
    const gate = promiseWithResolvers<unknown>();
    this.gates.push(gate);
    return gate.promise.then(() => value);
  }
  getChainTips() {
    return this.gated('getChainTips', { tip: 1 });
  }
  getBlock(param: unknown, options?: unknown) {
    return this.gated('getBlock', { param, options });
  }
  getBlockData(param: unknown) {
    return this.gated('getBlockData', { param });
  }
  getBlocks(from: number, limit: number, options?: unknown) {
    return this.gated('getBlocks', [{ from, limit, options }]);
  }
  getCheckpoints(from: number, limit: number, options?: unknown) {
    return this.gated('getCheckpoints', [{ from, limit, options }]);
  }
  getTxByHash() {
    this.count('getTxByHash');
    return Promise.resolve(this.#label);
  }
  getBlockNumber() {
    this.count('getBlockNumber');
    return Promise.resolve(BlockNumber(7));
  }
  release() {
    for (const gate of this.gates.splice(0)) {
      gate.resolve(undefined);
    }
  }
}

const wrap = (fake: FakeNode) => coalesceNodeReads(fake as unknown as AztecNode);

describe('coalesceNodeReads', () => {
  it('shares one in-flight read for the same key and separates different keys', async () => {
    const fake = new FakeNode();
    const node = wrap(fake);
    const a = node.getChainTips();
    const b = node.getChainTips();
    const c = node.getBlocks(BlockNumber(1), 50, { includeTransactions: true });
    const d = node.getBlocks(BlockNumber(1), 50, { includeTransactions: true });
    const e = node.getBlocks(BlockNumber(1), 10, { includeTransactions: true });
    expect(a).toBe(b);
    expect(c).toBe(d);
    expect(e).not.toBe(c);
    fake.release();
    await Promise.all([a, b, c, d, e]);
    expect(fake.calls).toEqual({ getChainTips: 1, getBlocks: 2 });
  });

  it('reads the wire again once the shared read settled', async () => {
    const fake = new FakeNode();
    const node = wrap(fake);
    const first = node.getChainTips();
    fake.release();
    await first;
    const second = node.getChainTips();
    fake.release();
    await second;
    expect(fake.calls.getChainTips).toBe(2);
    const block = node.getBlock(BlockNumber(5));
    const checkpoints = node.getCheckpoints(CheckpointNumber(2), 10, { includeBlocks: true });
    const data = node.getBlockData({ number: BlockNumber(5) });
    fake.release();
    await Promise.all([block, checkpoints, data]);
    const again = [
      node.getBlock(BlockNumber(5)),
      node.getCheckpoints(CheckpointNumber(2), 10, { includeBlocks: true }),
      node.getBlockData({ number: BlockNumber(5) }),
    ];
    fake.release();
    await Promise.all(again);
    expect(fake.calls).toMatchObject({ getBlock: 2, getCheckpoints: 2, getBlockData: 2 });
  });

  it('does not retain a rejection', async () => {
    const fake = new FakeNode();
    const node = wrap(fake);
    const failing = node.getChainTips();
    fake.gates.splice(0).forEach(gate => gate.reject(new Error('boom')));
    await expect(failing).rejects.toThrow('boom');
    const retry = node.getChainTips();
    fake.release();
    await expect(retry).resolves.toEqual({ tip: 1 });
    expect(fake.calls.getChainTips).toBe(2);
  });

  it('keys a read on every argument, including the include flags and the parameter shape', async () => {
    const fake = new FakeNode();
    const node = wrap(fake);
    const reads = [
      node.getBlock(BlockNumber(5)),
      node.getBlock(BlockNumber(5), { includeTransactions: true }),
      node.getBlock({ number: BlockNumber(5) }),
      node.getBlock('latest'),
      node.getBlocks(BlockNumber(1), 50),
      node.getBlocks(BlockNumber(1), 50, { onlyCheckpointed: true }),
      node.getBlocks(BlockNumber(1), 50, { onlyCheckpointed: undefined }),
    ];
    fake.release();
    await Promise.all(reads);
    expect(fake.calls.getBlock).toBe(4);
    expect(fake.calls.getBlocks).toBe(2);
  });

  it('passes every other method of a class-backed node through untouched', async () => {
    const fake = new FakeNode();
    const node = wrap(fake);
    await expect(node.getTxByHash({} as never)).resolves.toBe('private');
    await node.getTxByHash({} as never);
    await node.getBlockNumber('proven');
    await node.getBlockNumber('proven');
    expect(fake.calls).toEqual({ getTxByHash: 2, getBlockNumber: 2 });
    expect(typeof (node as unknown as FakeNode).release).toBe('function');
    expect((node as unknown as FakeNode).label).toBe('private');
    expect(node instanceof FakeNode).toBe(true);
  });
});
