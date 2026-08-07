import { BlockNumber, CheckpointNumber, EpochNumber } from '@aztec/foundation/branded-types';
import { EthAddress } from '@aztec/foundation/eth-address';
import { TxHash } from '@aztec/stdlib/tx';

import { ProverClaim, RewardContext } from '@oxide/l1-contracts/pool.js';

import { beforeEach, describe, expect, it, jest } from '@jest/globals';

import { BuildProverClaimResult, ClaimPolicy, DiscoveredClaim } from '../prover_claim_lib/index.js';
import { PortalContext, portalId } from '../types.js';
import { CapturedRange } from './first_prover_tracker.js';
import { ProverClaimBatchBuilder } from './prover_claim_batch_builder.js';

// Identity price oracle: token/native prices pass through, so profit is exactly tip - gas.
const priceOracle = {
  getGasCost: (g: bigint) => Promise.resolve(g),
  getBaseFee: () => Promise.resolve(0n),
  getNativeTokenPrice: (c: bigint) => Promise.resolve(c),
  getTokenPrice: (_t: EthAddress, amt: bigint) => Promise.resolve(amt),
} as any;

const zeroPolicy: ClaimPolicy = {
  minClaimProfit: 0n,
  minClaimProfitMarginBps: 0n,
  minBatchProfit: 0n,
  minBatchProfitMarginBps: 0n,
};

describe('ProverClaimBatchBuilder', () => {
  let context: PortalContext;
  let publish: jest.Mock<(...args: any[]) => Promise<{ confirmed: Promise<void> }>>;
  // Resolvers for each publish's `confirmed`, in publish order, so tests drive confirmation timing.
  let confirmedResolvers: Array<{ resolve: () => void; reject: (e: any) => void }>;
  let setLastProcessedCheckpoint: jest.Mock<(...args: any[]) => Promise<void>>;
  let claimed: jest.Mock<(...args: any[]) => Promise<boolean>>;

  const range: CapturedRange = {
    epoch: EpochNumber(1),
    rangeStartCheckpoint: CheckpointNumber(1),
    epochCheckpoints: [{ number: CheckpointNumber(1) }, { number: CheckpointNumber(2) }] as any,
  };
  const lastCheckpoint = CheckpointNumber(2);

  // Tip identifies a claim end to end: it drives selection (rewardContext.tip) and is echoed into the
  // published proverClaim.subsidyContext, so a published claim maps back to its tip.
  const makeClaim = (tip: bigint, block: number): DiscoveredClaim => {
    const rewardContext: RewardContext = {
      operationSelector: '0x12345678',
      epochNumber: EpochNumber(1),
      messageLeafIndex: BigInt(block),
      pathLength: 0n,
      tip,
      policyData: '0x',
    };
    return {
      portalId: portalId(context.l1Portal),
      checkpointNumber: CheckpointNumber(1),
      rewardContext,
      txRef: {
        epochNumber: EpochNumber(1),
        checkpointNumber: CheckpointNumber(1),
        blockNumber: BlockNumber(block),
        txHash: TxHash.random(),
      },
      withdrawalIndex: 0,
      leafId: BigInt(block),
    };
  };

  const publishedTips = () => publish.mock.calls.map(call => (call[1] as ProverClaim[]).map(c => c.subsidyContext.tip));

  const build = (
    claims: DiscoveredClaim[],
    portalPolicy: Partial<ClaimPolicy>,
    gas: bigint,
    onFatal?: (err: unknown) => void,
    // Blocks whose claim the adaptor reports as cut off, so the builder must exclude them from the batch.
    cutOffBlocks: Set<number> = new Set(),
  ) => {
    const byBlock = new Map(claims.map(c => [c.txRef.blockNumber as number, c.rewardContext]));
    const pool = {
      claimed,
      getContract: () => ({ estimateGas: { processProverClaims: () => Promise.resolve(gas) } }),
    } as any;
    const portal = {
      context,
      adaptor: {
        buildProverClaims: () => Promise.resolve([]),
        buildProverClaimData: (txRef: any, _wi: number, proofLength: bigint) =>
          Promise.resolve(
            cutOffBlocks.has(txRef.blockNumber)
              ? { status: 'error', reason: 'cut off by freeze' }
              : {
                  status: 'success',
                  proverClaim: {
                    claimData: '0x',
                    path: [],
                    proofLength,
                    checkpointNumber: CheckpointNumber(1),
                    subsidyContext: byBlock.get(txRef.blockNumber)!,
                  },
                },
          ),
      },
      subsidyModel: { quoteBatch: () => Promise.resolve({ subsidy: 0n }) },
      policy: portalPolicy,
    } as any;
    return new ProverClaimBatchBuilder({
      pool,
      portals: [portal],
      priceOracle,
      binding: {} as any,
      discoverer: { discover: () => Promise.resolve(claims) } as any,
      publisher: { publish } as any,
      store: { setLastProcessedCheckpoint } as any,
      defaultClaimPolicy: zeroPolicy,
      batchGasLimit: 10_000_000n,
      senderAddress: EthAddress.random(),
      onFatal,
    });
  };

  beforeEach(() => {
    context = { l1Portal: EthAddress.random(), token: EthAddress.random(), subsidyManager: EthAddress.random() } as any;
    confirmedResolvers = [];
    publish = jest.fn(() => {
      let resolve!: () => void;
      let reject!: (e: any) => void;
      const confirmed = new Promise<void>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      void confirmed.catch(() => {}); // handled by the builder's persist chain; silence harness noise
      confirmedResolvers.push({ resolve, reject });
      return Promise.resolve({ confirmed });
    });
    setLastProcessedCheckpoint = jest.fn(() => Promise.resolve());
    claimed = jest.fn(() => Promise.resolve(false));
  });

  it('publishes multiple batches when claims overflow the per-batch item cap', async () => {
    const claims = [makeClaim(3_000_000n, 1), makeClaim(2_000_000n, 2), makeClaim(1_000_000n, 3)];
    const builder = build(claims, { maxItemsPerBatch: 1 }, 50_000n);

    await builder.onRange(range);

    expect(publish).toHaveBeenCalledTimes(3);
    // One claim per batch, tip-descending.
    expect(publishedTips()).toEqual([[3_000_000n], [2_000_000n], [1_000_000n]]);

    // Checkpoint persists only after every publish's confirmation resolves.
    expect(setLastProcessedCheckpoint).not.toHaveBeenCalled();
    confirmedResolvers.forEach(r => r.resolve());
    await builder.stop();
    expect(setLastProcessedCheckpoint).toHaveBeenCalledTimes(1);
    expect(setLastProcessedCheckpoint).toHaveBeenCalledWith(lastCheckpoint);
  });

  it('stops the loop when the remainder is unprofitable, still persisting the checkpoint', async () => {
    const claims = [makeClaim(10_000_000n, 1), makeClaim(100n, 2)];
    const builder = build(claims, { maxItemsPerBatch: 1 }, 50_000n);

    await builder.onRange(range);

    // Big claim published; the 100-tip remainder (profit 100 - 50_000 < 0) is dropped.
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publishedTips()).toEqual([[10_000_000n]]);

    confirmedResolvers.forEach(r => r.resolve());
    await builder.stop();
    expect(setLastProcessedCheckpoint).toHaveBeenCalledWith(lastCheckpoint);
  });

  it('filters out claims already claimed on-chain', async () => {
    const claims = [makeClaim(3_000_000n, 1), makeClaim(2_000_000n, 2)];
    // leafId 1 is already claimed.
    claimed.mockImplementation((_portal: EthAddress, _epoch: EpochNumber, leafId: bigint) =>
      Promise.resolve(leafId === 1n),
    );
    const builder = build(claims, {}, 50_000n);

    await builder.onRange(range);

    expect(publish).toHaveBeenCalledTimes(1);
    expect(publishedTips()).toEqual([[2_000_000n]]);

    confirmedResolvers.forEach(r => r.resolve());
    await builder.stop();
    expect(setLastProcessedCheckpoint).toHaveBeenCalledWith(lastCheckpoint);
  });

  it('excludes a claim the adaptor reports as cut off, still persisting the checkpoint', async () => {
    const claims = [makeClaim(3_000_000n, 1), makeClaim(2_000_000n, 2)];
    // The block-1 claim is cut off by a freeze; only the block-2 claim reaches the batch.
    const builder = build(claims, {}, 50_000n, undefined, new Set([1]));

    await builder.onRange(range);

    expect(publish).toHaveBeenCalledTimes(1);
    expect(publishedTips()).toEqual([[2_000_000n]]);

    confirmedResolvers.forEach(r => r.resolve());
    await builder.stop();
    expect(setLastProcessedCheckpoint).toHaveBeenCalledWith(lastCheckpoint);
  });

  it('returns from onRange before confirmations and defers the checkpoint until they resolve', async () => {
    const claims = [makeClaim(3_000_000n, 1)];
    const builder = build(claims, {}, 50_000n);

    await builder.onRange(range); // returns at submission, before confirmations
    await new Promise(setImmediate);
    expect(setLastProcessedCheckpoint).not.toHaveBeenCalled();

    confirmedResolvers.forEach(r => r.resolve());
    await builder.stop();
    expect(setLastProcessedCheckpoint).toHaveBeenCalledWith(lastCheckpoint);
  });

  it('pipelines two ranges and persists their checkpoints in range order', async () => {
    const claims = [makeClaim(3_000_000n, 1)];
    const builder = build(claims, {}, 50_000n);
    const range2: CapturedRange = {
      epoch: EpochNumber(1),
      rangeStartCheckpoint: CheckpointNumber(3),
      epochCheckpoints: [{ number: CheckpointNumber(3) }, { number: CheckpointNumber(4) }] as any,
    };

    await builder.onRange(range); // publish[0] -> checkpoint 2
    await builder.onRange(range2); // publish[1] -> checkpoint 4
    expect(publish).toHaveBeenCalledTimes(2);

    // Resolve r2 first: its persist link still waits on r1's, so nothing persists.
    confirmedResolvers[1].resolve();
    await new Promise(setImmediate);
    expect(setLastProcessedCheckpoint).not.toHaveBeenCalled();

    // Resolve r1: c1 then c2, in range order.
    confirmedResolvers[0].resolve();
    await builder.stop();
    expect(setLastProcessedCheckpoint.mock.calls.map(c => c[0])).toEqual([CheckpointNumber(2), CheckpointNumber(4)]);
  });

  it('isolates a failing portal from the healthy one, but holds the checkpoint back', async () => {
    const contextB = { l1Portal: EthAddress.random(), token: EthAddress.random(), subsidyManager: EthAddress.random() };
    const claimA = makeClaim(3_000_000n, 1);
    const claimB = { ...makeClaim(2_000_000n, 2), portalId: portalId(contextB.l1Portal) };
    const byBlock = new Map([
      [1, claimA.rewardContext],
      [2, claimB.rewardContext],
    ]);

    const adaptor = {
      buildProverClaims: () => Promise.resolve([]),
      buildProverClaimData: (txRef: any, _wi: number, proofLength: bigint): Promise<BuildProverClaimResult> =>
        Promise.resolve({
          status: 'success',
          proverClaim: {
            claimData: '0x',
            path: [],
            proofLength,
            checkpointNumber: CheckpointNumber(1),
            subsidyContext: byBlock.get(txRef.blockNumber)!,
          },
        }),
    };
    const makePortal = (ctx: any) =>
      ({
        context: ctx,
        adaptor,
        subsidyModel: { quoteBatch: () => Promise.resolve({ subsidy: 0n }) },
        policy: {},
      }) as any;

    const pool = {
      claimed,
      getContract: () => ({
        estimateGas: {
          // Portal B's simulation reverts (e.g. its subsidy manager is pinned to another portal).
          processProverClaims: (args: readonly any[]) =>
            args[0] === contextB.l1Portal.toString()
              ? Promise.reject(new Error('WrongPortal'))
              : Promise.resolve(50_000n),
        },
      }),
    } as any;

    const onFatal = jest.fn();
    const builder = new ProverClaimBatchBuilder({
      pool,
      portals: [makePortal(context), makePortal(contextB)],
      priceOracle,
      binding: {} as any,
      discoverer: { discover: () => Promise.resolve([claimA, claimB]) } as any,
      publisher: { publish } as any,
      store: { setLastProcessedCheckpoint } as any,
      defaultClaimPolicy: zeroPolicy,
      batchGasLimit: 10_000_000n,
      senderAddress: EthAddress.random(),
      onFatal,
    });

    await builder.onRange(range);

    // Only portal A's claim publishes; portal B's failure is contained.
    expect(publishedTips()).toEqual([[3_000_000n]]);

    confirmedResolvers.forEach(r => r.resolve());
    await builder.stop();
    // Portal B's claim never reached a terminal state, so the cursor stays put and a restart replays the range.
    expect(setLastProcessedCheckpoint).not.toHaveBeenCalled();
    expect(onFatal).toHaveBeenCalledTimes(1);
  });

  it('excludes a permanently refused claim, publishing its same-portal sibling and advancing', async () => {
    // A withdrawal published with a signature the TEE never issued: the adaptor refuses it permanently. The refusal
    // must cost only that claim, never the honest sibling's reward.
    const claims = [makeClaim(0n, 1), makeClaim(3_000_000n, 2)];
    const builder = build(claims, {}, 50_000n, undefined, new Set([1]));

    await builder.onRange(range);

    expect(publishedTips()).toEqual([[3_000_000n]]);

    confirmedResolvers.forEach(r => r.resolve());
    await builder.stop();
    // Every claim is terminal — one published, one permanently excluded — so the range completes.
    expect(setLastProcessedCheckpoint).toHaveBeenCalledWith(lastCheckpoint);
  });

  it.each([
    ['returns retry', (): Promise<BuildProverClaimResult> => Promise.resolve({ status: 'retry', reason: 'node down' })],
    ['throws', (): Promise<BuildProverClaimResult> => Promise.reject(new Error('node down'))],
  ])('holds the checkpoint when a claim build %s, still publishing its sibling', async (_label, fail) => {
    const onFatal = jest.fn();
    const claims = [makeClaim(1_000_000n, 1), makeClaim(3_000_000n, 2)];
    const builder = build(claims, {}, 50_000n, onFatal);
    const adaptor = (builder as any).portals.get(portalId(context.l1Portal)).adaptor;
    const buildData = adaptor.buildProverClaimData;
    adaptor.buildProverClaimData = (txRef: any, ...rest: any[]) =>
      txRef.blockNumber === 1 ? fail() : buildData(txRef, ...rest);

    await builder.onRange(range);

    // The unresolved claim never aborts its sibling: the honest claim still publishes.
    expect(publishedTips()).toEqual([[3_000_000n]]);

    confirmedResolvers.forEach(r => r.resolve());
    await builder.stop();
    // The block-1 claim may still succeed later, so the cursor must not pass it.
    expect(setLastProcessedCheckpoint).not.toHaveBeenCalled();
    expect(onFatal).toHaveBeenCalledTimes(1);
  });

  it('goes fatal on a rejected confirmation: onFatal once, no persist, next onRange rejects', async () => {
    const onFatal = jest.fn();
    const claims = [makeClaim(3_000_000n, 1)];
    const builder = build(claims, {}, 50_000n, onFatal);

    await builder.onRange(range);
    confirmedResolvers[0].reject(new Error('reorged out or reverted'));
    await builder.stop();

    expect(onFatal).toHaveBeenCalledTimes(1);
    expect(setLastProcessedCheckpoint).not.toHaveBeenCalled();
    await expect(builder.onRange(range)).rejects.toThrow(/reorged out or reverted/);
  });
});
