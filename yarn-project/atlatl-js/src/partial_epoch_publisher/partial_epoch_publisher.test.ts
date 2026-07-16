import { BlockNumber, CheckpointNumber, EpochNumber } from '@aztec/foundation/branded-types';
import { Checkpoint } from '@aztec/stdlib/checkpoint';
import { AztecNode, ProverNodeApi } from '@aztec/stdlib/interfaces/server';

import { beforeEach, describe, expect, it, jest } from '@jest/globals';

import { PartialEpochPublisher, PartialEpochPublisherOptions } from './partial_epoch_publisher.js';
import { PartialProofDecision, PartialProofPolicy } from './types.js';

describe('PartialEpochPublisher', () => {
  const epoch = EpochNumber(1);
  // Evaluated prefix: checkpoints 1..2. Extended (synced) prefix: checkpoints 1..3.
  const cp = (n: number): Checkpoint => ({ number: CheckpointNumber(n) }) as unknown as Checkpoint;
  const evaluated = [cp(1), cp(2)];
  const lastCheckpoint = 2;
  const extended = [cp(1), cp(2), cp(3)];

  let shouldSubmit: jest.Mock<(input: { checkpoints: Checkpoint[] }) => Promise<PartialProofDecision>>;
  let startProof: jest.Mock<() => Promise<void>>;
  let getL2Tips: jest.Mock<() => Promise<any>>;
  let jobs: { uuid: string; status: string; epochNumber: EpochNumber }[];
  let tip: number;

  const node = {
    getCheckpointsDataForEpoch: () => Promise.resolve(extended.map(c => ({ checkpointNumber: c.number }))),
    getCheckpoints: () => Promise.resolve(extended.map(c => ({ checkpoint: c }))),
  } as unknown as AztecNode;

  const makePublisher = () => {
    const policy = { shouldSubmit } as unknown as PartialProofPolicy;
    const proverNode = {
      getL2Tips,
      startProof,
      getJobs: () => Promise.resolve(jobs),
    } as unknown as ProverNodeApi;

    const options: PartialEpochPublisherOptions = {
      node,
      partialProofPolicy: policy,
      proverNode,
      epochDuration: 32,
      fromBlock: BlockNumber(0),
      timings: {
        syncPollIntervalMs: 1,
        syncTimeoutMs: 1_000,
        settleDelayMs: 1,
        completionPollIntervalMs: 1,
        completionTimeoutMs: 1_000,
      },
    };
    return new PartialEpochPublisher(options);
  };

  // Drive one evaluation to completion via the private handler + worker.
  const run = async (publisher: PartialEpochPublisher, checkpoints: Checkpoint[]) => {
    (publisher as any).onEpochCheckpoints(epoch, checkpoints);
    await (publisher as any).worker;
  };

  beforeEach(() => {
    jobs = [];
    tip = lastCheckpoint;
    shouldSubmit = jest.fn(() => Promise.resolve({ submit: true }));
    // Each started proof appears as a completed job, so the completion wait exits immediately.
    startProof = jest.fn(() => {
      jobs.push({ uuid: `job-${jobs.length + 1}`, status: 'completed', epochNumber: epoch });
      return Promise.resolve();
    });
    getL2Tips = jest.fn(() => Promise.resolve({ checkpointed: { checkpoint: { number: CheckpointNumber(tip) } } }));
  });

  it('re-prices the synced prefix and proves it when the tip advanced and re-evaluation says submit', async () => {
    tip = 3;
    const publisher = makePublisher();
    await run(publisher, evaluated);

    expect(shouldSubmit).toHaveBeenCalledTimes(2);
    expect(shouldSubmit.mock.calls[1][0].checkpoints).toHaveLength(extended.length);
    expect(startProof).toHaveBeenCalledTimes(1);
  });

  it('does not prove when the tip advanced but re-evaluation says wait', async () => {
    tip = 3;
    const publisher = makePublisher();
    shouldSubmit
      .mockImplementationOnce(() => Promise.resolve({ submit: true }))
      .mockImplementationOnce(() => Promise.resolve({ submit: false }));
    await run(publisher, evaluated);

    expect(shouldSubmit).toHaveBeenCalledTimes(2);
    expect(startProof).not.toHaveBeenCalled();
  });

  it('proves without re-evaluating when the tip equals the evaluated last checkpoint', async () => {
    tip = lastCheckpoint;
    const publisher = makePublisher();
    await run(publisher, evaluated);

    expect(shouldSubmit).toHaveBeenCalledTimes(1);
    expect(startProof).toHaveBeenCalledTimes(1);
  });

  it('does nothing when the initial evaluation says wait', async () => {
    const publisher = makePublisher();
    shouldSubmit.mockImplementation(() => Promise.resolve({ submit: false }));
    await run(publisher, evaluated);

    expect(shouldSubmit).toHaveBeenCalledTimes(1);
    expect(getL2Tips).not.toHaveBeenCalled();
    expect(startProof).not.toHaveBeenCalled();
  });

  it('skips a redelivered prefix the tip-extension re-price already decided on', async () => {
    tip = 3;
    const publisher = makePublisher();
    await run(publisher, evaluated);
    await run(publisher, extended);

    expect(shouldSubmit).toHaveBeenCalledTimes(2);
    expect(startProof).toHaveBeenCalledTimes(1);
  });

  it('evaluates a prefix extending past the already-evaluated tip', async () => {
    tip = 3;
    const publisher = makePublisher();
    await run(publisher, evaluated);
    tip = 4;
    await run(publisher, [...extended, cp(4)]);

    expect(shouldSubmit).toHaveBeenCalledTimes(3);
    expect(startProof).toHaveBeenCalledTimes(2);
  });

  it('re-evaluates a previously decided prefix after a reorg', async () => {
    tip = 3;
    const publisher = makePublisher();
    await run(publisher, evaluated);
    await (publisher as any).onChainPruned(BlockNumber(0));
    await run(publisher, extended);

    expect(shouldSubmit).toHaveBeenCalledTimes(3);
    expect(startProof).toHaveBeenCalledTimes(2);
  });
});
