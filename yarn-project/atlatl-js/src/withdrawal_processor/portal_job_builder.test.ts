import { BlockNumber, CheckpointNumber, EpochNumber } from '@aztec/foundation/branded-types';
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';
import { SiblingPath } from '@aztec/foundation/trees';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { computeL2ToL1MessageHash } from '@aztec/stdlib/hash';
import type { L2ToL1MembershipWitness } from '@aztec/stdlib/messaging';
import { TxHash } from '@aztec/stdlib/tx';

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

import { PortalJobBuilder } from './portal_job_builder.js';
import {
  Binding,
  BuildProcessDataResult,
  DecodedMessage,
  DiscoveryCursor,
  ObservedTx,
  PortalConfig,
  PortalContext,
  ProvenWithdrawalJob,
} from './types.js';
import { InMemoryWithdrawalJobStore } from './withdrawal_job_store.js';

function makeWitness(): L2ToL1MembershipWitness {
  return {
    epochNumber: EpochNumber(1),
    numCheckpointsInEpoch: 1,
    root: Fr.random(),
    leafIndex: 0n,
    siblingPath: new SiblingPath<number>(
      4,
      Array.from({ length: 4 }, () => Fr.ZERO.toBuffer()),
    ),
  };
}

// A node stub exposing only the methods `PortalJobBuilder` touches. By default it reports a tip far ahead and
// resolves a membership witness for any message, so a discovered job is provable as-is. Tests override
// `getL2ToL1MembershipWitness` to exercise the missing-witness and throwing paths.
function makeNode() {
  return {
    getBlockNumber: jest.fn((_tag?: unknown) => Promise.resolve(BlockNumber(100))),
    getL2ToL1MembershipWitness: jest.fn(
      (_txHash: TxHash, _messageHash: Fr): Promise<L2ToL1MembershipWitness | undefined> =>
        Promise.resolve(makeWitness()),
    ),
  };
}

const MAX_RETRIES = 3;

describe('PortalJobBuilder', () => {
  let store: InMemoryWithdrawalJobStore;
  let node: ReturnType<typeof makeNode>;
  let context: PortalContext;
  let binding: Binding;
  let decoded: DecodedMessage[];
  let buildResult: BuildProcessDataResult;
  let decodeMessages: jest.Mock<(tx: ObservedTx, portal: PortalContext) => DecodedMessage[]>;
  let buildProcessData: jest.Mock<(...args: any[]) => BuildProcessDataResult>;
  let onError: jest.Mock<(error: unknown) => void>;
  let builder: PortalJobBuilder;

  const message = (withdrawalIndex: number): DecodedMessage => ({
    content: Fr.random(),
    operationSelector: '0x12345678',
    l1Recipient: EthAddress.random(),
    processorTip: 100n,
    proverTip: 10n,
    policyData: '0x',
    withdrawalIndex,
  });

  // The message hash discovery derives from a decoded message and the portal binding.
  const hashOf = (m: DecodedMessage): Fr =>
    computeL2ToL1MessageHash({
      l2Sender: context.l2Portal,
      l1Recipient: context.l1Portal,
      content: m.content,
      rollupVersion: binding.rollupVersion,
      chainId: binding.chainId,
    });

  // The tx carries the on-chain L2-to-L1 messages discovery validates decoded logs against; defaults to the hashes
  // of the current `decoded` set so every decoded log has a backing message. Pass `msgs` to override.
  const observedTx = (blockNumber: number, checkpointNumber = 1000, msgs: Fr[] = decoded.map(hashOf)): ObservedTx => ({
    epochNumber: EpochNumber(1),
    checkpointNumber: CheckpointNumber(checkpointNumber),
    blockNumber: BlockNumber(blockNumber),
    txIndexInBlock: 0,
    txEffect: { txHash: TxHash.random(), l2ToL1Msgs: msgs } as any,
  });

  // A discovery cursor keyed to the block; its checkpoint number tracks the block so successive cursors advance.
  const cursor = (blockNumber: number, checkpointNumber = blockNumber): DiscoveryCursor => ({
    checkpointNumber: CheckpointNumber(checkpointNumber),
    blockNumber: BlockNumber(blockNumber),
    blockHash: `0x${blockNumber.toString(16).padStart(64, '0')}`,
  });

  beforeEach(async () => {
    store = new InMemoryWithdrawalJobStore();
    node = makeNode();
    context = {
      l1Portal: EthAddress.random(),
      l2Portal: await AztecAddress.random(),
      token: EthAddress.random(),
      subsidyManager: EthAddress.random(),
    };
    binding = { rollupVersion: new Fr(1), chainId: new Fr(1), epochDuration: 32 };
    decoded = [message(0)];
    buildResult = { status: 'success', processData: '0xabcd' };
    decodeMessages = jest.fn(() => decoded);
    buildProcessData = jest.fn(() => buildResult);
    onError = jest.fn();

    const portal: PortalConfig = {
      context,
      adaptor: {
        decodeMessages: (tx, portalCtx) => decodeMessages(tx, portalCtx),
        buildProcessData: (tx, msg, portalCtx) => buildProcessData(tx, msg, portalCtx),
      },
    };

    builder = new PortalJobBuilder({
      binding,
      node: node as any,
      portals: [portal],
      store,
      retryIntervalMs: 1_000_000,
      maxRetries: MAX_RETRIES,
      onError,
    });
    // Start only the internal serial queue, not the periodic retry loop: the queue-driven ops are what we test
    // here, retry is exercised by calling processProven directly, and skipping the loop avoids both timing
    // nondeterminism and a leaked long-interval sleep timer.
    (builder as any).queue.start();
  });

  afterEach(async () => {
    await builder.stop();
  });

  it('decodes observed txs into discovered jobs', async () => {
    await builder.discoverJobs(cursor(5), [observedTx(5)]);

    const jobs = await store.getJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0].status).toBe('discovered');
    expect(jobs[0].message.operationSelector).toBe('0x12345678');
    expect(jobs[0].message.messageHash).toBeDefined();
  });

  it('ignores decoded messages whose hash is not among the tx’s L2→L1 messages', async () => {
    // A withdrawal aimed at a different portal decodes fine but binds to that portal's addresses, so the
    // hash computed with this portal's context is absent from the tx.
    const tx = observedTx(5);
    (tx.txEffect as any).l2ToL1Msgs = [Fr.random()];

    await builder.discoverJobs(cursor(5), [tx]);

    expect(await store.getJobs()).toHaveLength(0);
  });

  it('does not re-discover jobs for a block already processed', async () => {
    await builder.discoverJobs(cursor(5), [observedTx(5)]);
    await builder.discoverJobs(cursor(5), [observedTx(5)]);

    expect(await store.getJobs()).toHaveLength(1);
  });

  it('surfaces a duplicate-job error via onError without stopping the pipeline', async () => {
    // Two decoded messages sharing a withdrawal index collide on the same job id within one add batch.
    decoded = [message(0), message(0)];
    await builder.discoverJobs(cursor(5), [observedTx(5)]);

    expect(onError).toHaveBeenCalledTimes(1);
    expect(await store.getJobs()).toHaveLength(0);

    // The builder keeps working: a later, non-colliding discovery still lands.
    decoded = [message(0)];
    await builder.discoverJobs(cursor(6), [observedTx(6)]);
    expect(await store.getJobs()).toHaveLength(1);
  });

  it('skips a decoded log with no backing L2-to-L1 message but keeps a valid sibling in the same tx', async () => {
    // The first log is forged (no backing message); the second is real.
    decoded = [message(0), message(1)];
    const tx = observedTx(5, 1000, [hashOf(decoded[1])]);

    await builder.discoverJobs(cursor(5), [tx]);

    const jobs = await store.getJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0].message.withdrawalIndex).toBe(1);
    expect(jobs[0].message.messageIndexInTx).toBe(0);
    expect(onError).not.toHaveBeenCalled();
  });

  it('pairs duplicate-content logs with distinct message indices', async () => {
    // Two logs with identical content (hence identical hashes) but distinct withdrawal indices.
    const content = Fr.random();
    decoded = [
      { ...message(0), content },
      { ...message(1), content },
    ];
    const hash = hashOf(decoded[0]);
    const tx = observedTx(5, 1000, [hash, hash]);

    await builder.discoverJobs(cursor(5), [tx]);

    const jobs = (await store.getJobs()).sort((a, b) => a.message.withdrawalIndex - b.message.withdrawalIndex);
    expect(jobs).toHaveLength(2);
    expect(jobs[0].message.messageIndexInTx).toBe(0);
    expect(jobs[1].message.messageIndexInTx).toBe(1);
  });

  it('isolates a decode throw to its tx: other txs in the batch still discover and the cursor advances', async () => {
    const good = message(0);
    const bad = observedTx(5);
    const ok = observedTx(6, 6, [hashOf(good)]);
    decodeMessages.mockImplementation((tx: ObservedTx) => {
      if (tx.txEffect.txHash.toString() === bad.txEffect.txHash.toString()) {
        throw new Error('malformed log');
      }
      return [good];
    });

    await builder.discoverJobs(cursor(6), [bad, ok]);

    const jobs = await store.getJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0].tx.blockNumber).toBe(6);
    expect(await store.getCursor()).toMatchObject({ checkpointNumber: 6 });
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('retries a job whose membership witness is not yet available, tombstoning it once the budget is exhausted', async () => {
    await builder.discoverJobs(cursor(5), [observedTx(5)]);
    node.getL2ToL1MembershipWitness.mockResolvedValue(undefined);

    // The witness may just not be resolvable yet (e.g. no covering Outbox root), so the job survives...
    for (let i = 0; i < MAX_RETRIES; i++) {
      await builder.processProven({ toBlock: BlockNumber(100) });
      expect((await store.getJobs())[0].status).toBe('discovered');
    }
    // ...until the pass that exceeds the budget tombstones it.
    await builder.processProven({ toBlock: BlockNumber(100) });
    const [job] = await store.getJobs();
    expect(job.status).toBe('failed');
    expect((job as any).failureReason).toMatch(/membership witness not available/);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('promotes a discovered job to proven, preserving the discovered operation selector', async () => {
    await builder.discoverJobs(cursor(5), [observedTx(5)]);
    buildResult = {
      status: 'success',
      processData: '0xabcd',
    };

    await builder.processProven({ toBlock: BlockNumber(100) });

    const [job] = (await store.getJobs()) as ProvenWithdrawalJob[];
    expect(job.status).toBe('proven');
    expect(job.processData).toBe('0xabcd');
    expect(job.message.operationSelector).toBe('0x12345678');
    expect(job.message.membershipWitness).toBeDefined();
    expect(job.message.leafId).toBeDefined();
  });

  it('tombstones a discovered job when buildProcessData returns an error', async () => {
    await builder.discoverJobs(cursor(5), [observedTx(5)]);
    buildResult = { status: 'error', reason: 'non-compliant' };

    await builder.processProven({ toBlock: BlockNumber(100) });

    const [job] = await store.getJobs();
    expect(job.status).toBe('failed');
    expect((job as any).failureReason).toMatch(/non-compliant/);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('isolates a failing job in a batch: the other still builds and the pipeline survives', async () => {
    // First job is provable: only its message hash resolves to a witness.
    await builder.discoverJobs(cursor(5), [observedTx(5)]);
    const [good] = await store.getJobs();
    node.getL2ToL1MembershipWitness.mockImplementation((_txHash, messageHash) =>
      messageHash.equals(good.message.messageHash)
        ? Promise.resolve(makeWitness())
        : Promise.reject(new Error('message not in epoch')),
    );

    // Second job's message is absent from the epoch, so its witness lookup throws mid-batch.
    decoded = [message(0)];
    await builder.discoverJobs(cursor(6), [observedTx(6)]);

    await builder.processProven({ toBlock: BlockNumber(100) });

    const jobs = await store.getJobs();
    expect(jobs).toHaveLength(2);
    expect(jobs.find(j => j.tx.blockNumber === 5)?.status).toBe('proven');
    expect(jobs.find(j => j.tx.blockNumber === 6)?.status).toBe('discovered');
  });

  it('keeps a discovered job for retry when buildProcessData returns retry', async () => {
    await builder.discoverJobs(cursor(5), [observedTx(5)]);
    buildResult = { status: 'retry', reason: 'transient' };

    await builder.processProven({ toBlock: BlockNumber(100) });

    const jobs = await store.getJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0].status).toBe('discovered');
  });

  it('retries a job that asked for a retry and promotes it once the retry succeeds', async () => {
    await builder.discoverJobs(cursor(5), [observedTx(5)]);
    buildResult = { status: 'retry', reason: 'transient' };

    // First pass: the build asks for a retry, so the job is kept as discovered.
    await builder.processDiscovered();
    expect((await store.getJobs())[0].status).toBe('discovered');

    // The transient condition clears; the retry pass (the entry point the periodic loop uses) promotes it.
    buildResult = { status: 'success', processData: '0xabcd' };
    await builder.processDiscovered();
    expect((await store.getJobs())[0].status).toBe('proven');
  });

  it('tombstones a job that keeps requesting a retry once it exhausts its retry budget', async () => {
    await builder.discoverJobs(cursor(5), [observedTx(5)]);
    buildResult = { status: 'retry', reason: 'still not ready' };

    // It survives up to maxRetries re-processing passes...
    for (let i = 0; i < MAX_RETRIES; i++) {
      await builder.processDiscovered();
      expect((await store.getJobs())[0].status).toBe('discovered');
    }
    // ...then the pass that would exceed the budget tombstones it and alerts the caller.
    await builder.processDiscovered();
    const [job] = await store.getJobs();
    expect(job.status).toBe('failed');
    expect((job as any).failureReason).toMatch(/still not ready/);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('does not reprocess a job that was tombstoned with a terminal error', async () => {
    await builder.discoverJobs(cursor(5), [observedTx(5)]);
    buildResult = { status: 'error', reason: 'non-compliant' };

    await builder.processDiscovered();
    expect((await store.getJobs())[0].status).toBe('failed');

    // Even if a build would now succeed, the failed job is excluded from the discovery query and never rebuilt.
    buildResult = { status: 'success', processData: '0xabcd' };
    await builder.processDiscovered();
    const jobs = await store.getJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0].status).toBe('failed');
  });

  it('rebuilds a retrying job from scratch rather than reusing its prior processData', async () => {
    // Seed a retrying job carrying stale processData from an earlier attempt.
    await builder.discoverJobs(cursor(5), [observedTx(5)]);
    const [discovered] = await store.getJobs();
    await store.updateJobs([
      {
        ...discovered,
        status: 'retrying',
        processData: '0xstale',
        message: {
          ...discovered.message,
          leafId: 1n,
          membershipWitness: { leafIndex: 0n, siblingPath: { pathSize: 10 } },
        },
      } as any,
    ]);
    buildResult = { status: 'success', processData: '0xfresh' };

    await builder.processProven({ toBlock: BlockNumber(100) });

    const [job] = (await store.getJobs()) as ProvenWithdrawalJob[];
    expect(job.status).toBe('proven');
    // The stale processData was not reused — the adaptor rebuilt it.
    expect(job.processData).toBe('0xfresh');
  });

  it('prunes jobs past the last surviving block and keeps earlier ones', async () => {
    await builder.discoverJobs(cursor(5), [observedTx(5, /* checkpoint */ 1)]);
    await builder.discoverJobs(cursor(10), [observedTx(10, /* checkpoint */ 2)]);

    // The re-org kept the chain up to block 7.
    await builder.processPruned({ number: BlockNumber(7) });

    const jobs = await store.getJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0].tx.blockNumber).toBe(5);
  });

  it('reads the proven tip from the node once before the first proven event', async () => {
    const runSpy = jest.spyOn(builder as any, 'runProcessProven');
    await builder.processDiscovered();
    await builder.processDiscovered();
    expect(node.getBlockNumber).toHaveBeenCalledTimes(1);
    expect(node.getBlockNumber).toHaveBeenCalledWith('proven');
    expect(runSpy).toHaveBeenCalledTimes(2);
    expect(runSpy).toHaveBeenLastCalledWith(BlockNumber(100));
  });

  it('scans to the tip the last proven event delivered without a node read', async () => {
    const runSpy = jest.spyOn(builder as any, 'runProcessProven');
    await builder.processProven({ toBlock: BlockNumber(40) });
    await builder.processProven({ toBlock: BlockNumber(30) });
    await builder.processDiscovered();
    expect(node.getBlockNumber).not.toHaveBeenCalled();
    expect(runSpy).toHaveBeenLastCalledWith(BlockNumber(40));
  });

  it('keeps a proven tip that arrived while the first node read was pending', async () => {
    let release!: (value: BlockNumber) => void;
    node.getBlockNumber.mockReturnValueOnce(new Promise<BlockNumber>(resolve => (release = resolve)));
    const runSpy = jest.spyOn(builder as any, 'runProcessProven');
    const discovered = builder.processDiscovered();
    await builder.processProven({ toBlock: BlockNumber(120) });
    release(BlockNumber(100));
    await discovered;
    expect(runSpy).toHaveBeenLastCalledWith(BlockNumber(120));
  });

  it('keeps the proven frontier of a prune that arrived while the first node read was pending', async () => {
    let release!: (value: BlockNumber) => void;
    node.getBlockNumber.mockReturnValueOnce(new Promise<BlockNumber>(resolve => (release = resolve)));
    const runSpy = jest.spyOn(builder as any, 'runProcessProven');
    const discovered = builder.processDiscovered();
    await builder.processPruned({ number: BlockNumber(90) }, { number: BlockNumber(80) });
    release(BlockNumber(100));
    await discovered;
    expect(runSpy).toHaveBeenLastCalledWith(BlockNumber(80));
  });

  it('takes the proven frontier the prune event carries, and falls back to the agreed block', async () => {
    const runSpy = jest.spyOn(builder as any, 'runProcessProven');
    await builder.processProven({ toBlock: BlockNumber(40) });
    await builder.processPruned({ number: BlockNumber(50) }, { number: BlockNumber(38) });
    await builder.processDiscovered();
    expect(runSpy).toHaveBeenLastCalledWith(BlockNumber(38));
    await builder.processPruned({ number: BlockNumber(25) });
    await builder.processDiscovered();
    expect(node.getBlockNumber).not.toHaveBeenCalled();
    expect(runSpy).toHaveBeenLastCalledWith(BlockNumber(25));
  });

  it('shares one first node read between concurrent discoveries and retries it after a failure', async () => {
    node.getBlockNumber.mockReturnValueOnce(Promise.reject(new Error('node down')));
    await expect(builder.processDiscovered()).rejects.toThrow('node down');
    await Promise.all([builder.processDiscovered(), builder.processDiscovered()]);
    expect(node.getBlockNumber).toHaveBeenCalledTimes(2);
  });

  it('coalesces concurrent processProven triggers onto a single run', async () => {
    const runSpy = jest.spyOn(builder as any, 'runProcessProven');

    await Promise.all([
      builder.processProven({ toBlock: BlockNumber(100) }),
      builder.processProven({ toBlock: BlockNumber(100) }),
    ]);

    expect(runSpy).toHaveBeenCalledTimes(1);
  });

  it('does not let the retry loop start a second processProven while one triggered elsewhere is in flight', async () => {
    // A dedicated builder so we can run the real retry loop (the shared setup starts only the queue). A short
    // interval keeps the leaked foundation sleep timer brief on stop.
    const local = new PortalJobBuilder({
      binding,
      node: node as any,
      portals: [
        {
          context,
          adaptor: { decodeMessages: () => [], buildProcessData: () => buildResult },
        },
      ],
      store,
      retryIntervalMs: 500,
      maxRetries: MAX_RETRIES,
      onError,
    });

    // Gate the underlying run so the first processProven stays in flight.
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const runSpy = jest.spyOn(local as any, 'runProcessProven').mockReturnValue(gate);

    // Another source kicks off processProven; it blocks on the gate.
    const external = local.processProven({ toBlock: BlockNumber(100) });

    // Start the real retry loop: its immediate fire (and any fire while the run is gated) must coalesce onto the
    // in-flight run rather than starting a second one.
    local.start();
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(runSpy).toHaveBeenCalledTimes(1);

    // Once the in-flight run finishes, the loop is sleeping its interval, so it does not immediately re-run.
    release();
    await external;
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(runSpy).toHaveBeenCalledTimes(1);

    await local.stop();
  });

  it('times the retry interval from when the in-flight run ended, not from when the loop called processProven', async () => {
    const interval = 100;
    const local = new PortalJobBuilder({
      binding,
      node: node as any,
      portals: [
        {
          context,
          adaptor: { decodeMessages: () => [], buildProcessData: () => buildResult },
        },
      ],
      store,
      retryIntervalMs: interval,
      maxRetries: MAX_RETRIES,
      onError,
    });

    const callTimes: number[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    let firstCall = true;
    jest.spyOn(local as any, 'runProcessProven').mockImplementation(() => {
      callTimes.push(Date.now());
      if (firstCall) {
        firstCall = false;
        return gate; // the externally-triggered run stays in flight until released
      }
      return Promise.resolve();
    });

    // Another source starts the run; the loop's fires must coalesce onto it while it is gated.
    const external = local.processProven({ toBlock: BlockNumber(100) });
    local.start();

    // Hold the run well past the interval. The loop is blocked inside `await fn()`, so no second run starts even
    // though far more than `interval` has elapsed since the loop first called processProven.
    await new Promise(resolve => setTimeout(resolve, interval * 3.5));
    const releaseTime = Date.now();
    expect(callTimes.filter(t => t < releaseTime)).toHaveLength(1);

    release();
    await external;

    // The next run lands about one interval after the in-flight run ended, not immediately.
    await new Promise(resolve => setTimeout(resolve, interval * 2.5));
    await local.stop();

    expect(callTimes[1]).toBeGreaterThanOrEqual(releaseTime + interval / 2);
  });
});
