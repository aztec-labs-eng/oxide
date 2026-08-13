import { BlockNumber, CheckpointNumber, EpochNumber } from '@aztec/foundation/branded-types';
import { EthAddress } from '@aztec/foundation/eth-address';
import { TxHash } from '@aztec/stdlib/tx';

import { ProverClaim, RewardContext } from '@oxide/l1-contracts/pool.js';

import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { maxUint256 } from 'viem';

import { BuildProverClaimResult, DiscoveredClaim } from '../prover_claim_lib/index.js';
import { PortalContext, portalId } from '../types.js';
import { CapturedRange } from './first_prover_tracker.js';
import { ProverClaimBatchBuilder, ProverClaimBatchBuilderOptions } from './prover_claim_batch_builder.js';

// Identity price oracle: token/native prices pass through and gas costs 1 wei, so profit is exactly tip - gas.
const priceOracle = {
  weiToUSD: (wei: bigint) => Promise.resolve(wei),
} as any;

const getEffectiveGasPriceWei = () => Promise.resolve(1n);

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
    // Estimated gas per claim: the mock's batch estimate scales with the claim count, so the tx gas cap can
    // drive batch splitting.
    gasPerClaim: bigint,
    onFatal?: (err: unknown) => void,
    // Blocks whose claim the adaptor reports as cut off, so the builder must exclude them from the batch.
    cutOffBlocks: Set<number> = new Set(),
    // Blocks whose claim the adaptor throws on, as the signer does for an unsignable withdrawal.
    throwBlocks: Set<number> = new Set(),
    overrides: Partial<ProverClaimBatchBuilderOptions> = {},
  ) => {
    const byBlock = new Map(claims.map(c => [c.txRef.blockNumber as number, c.rewardContext]));
    const pool = {
      claimed,
      getContract: () => ({
        estimateGas: {
          processProverClaims: (args: readonly any[]) =>
            Promise.resolve(gasPerClaim * BigInt((args[2] as unknown[]).length)),
        },
        // The Pool returns `(totalTip, totalSubsidy)`; the builder reads the subsidy out of the simulation.
        simulate: { processProverClaims: () => Promise.resolve({ result: 0n }) },
      }),
    } as any;
    const portal = {
      context,
      adaptor: {
        buildProverClaims: () => Promise.resolve([]),
        buildProverClaimData: (txRef: any, _wi: number, proofLength: bigint) =>
          throwBlocks.has(txRef.blockNumber)
            ? Promise.reject(new Error(`Signature verification failed for withdrawal in ${txRef.blockNumber}`))
            : Promise.resolve(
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
    } as any;
    return new ProverClaimBatchBuilder({
      pool,
      portals: [portal],
      priceOracle,
      getEffectiveGasPriceWei,
      binding: {} as any,
      discoverer: { discover: () => Promise.resolve(claims) } as any,
      publisher: { publish } as any,
      store: { setLastProcessedCheckpoint } as any,
      minBatchProfit: 0n,
      batchGasLimit: 10_000_000n,
      maxClaimGasPriceWei: maxUint256,
      senderAddress: EthAddress.random(),
      onFatal,
      ...overrides,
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

  it('stops the loop when the remainder is unprofitable, still persisting the checkpoint', async () => {
    const claims = [makeClaim(10_000_000n, 1), makeClaim(100n, 2)];
    // The gas cap fits one claim per batch, so the low-tip claim is left as its own remainder batch.
    const builder = build(claims, 50_000n, undefined, new Set(), new Set(), { batchGasLimit: 50_000n });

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
    const builder = build(claims, 50_000n);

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
    const builder = build(claims, 50_000n, undefined, new Set([1]));

    await builder.onRange(range);

    expect(publish).toHaveBeenCalledTimes(1);
    expect(publishedTips()).toEqual([[2_000_000n]]);

    confirmedResolvers.forEach(r => r.resolve());
    await builder.stop();
    expect(setLastProcessedCheckpoint).toHaveBeenCalledWith(lastCheckpoint);
  });

  it('excludes a claim the adaptor throws on, still publishing its same-portal siblings', async () => {
    const claims = [makeClaim(3_000_000n, 1), makeClaim(2_000_000n, 2)];
    // Anyone can publish a withdrawal log the signer refuses to sign; that claim must not abort the portal batch.
    const builder = build(claims, 50_000n, undefined, new Set(), new Set([1]));

    await builder.onRange(range);

    expect(publish).toHaveBeenCalledTimes(1);
    expect(publishedTips()).toEqual([[2_000_000n]]);

    confirmedResolvers.forEach(r => r.resolve());
    await builder.stop();
    expect(setLastProcessedCheckpoint).toHaveBeenCalledWith(lastCheckpoint);
  });

  it('returns from onRange before confirmations and defers the checkpoint until they resolve', async () => {
    const claims = [makeClaim(3_000_000n, 1)];
    const builder = build(claims, 50_000n);

    await builder.onRange(range); // returns at submission, before confirmations
    await new Promise(setImmediate);
    expect(setLastProcessedCheckpoint).not.toHaveBeenCalled();

    confirmedResolvers.forEach(r => r.resolve());
    await builder.stop();
    expect(setLastProcessedCheckpoint).toHaveBeenCalledWith(lastCheckpoint);
  });

  it('pipelines two ranges and persists their checkpoints in range order', async () => {
    const claims = [makeClaim(3_000_000n, 1)];
    const builder = build(claims, 50_000n);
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

  it('isolates a failing portal: the healthy portal publishes and the checkpoint persists', async () => {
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
        simulate: { processProverClaims: () => Promise.resolve({ result: 0n }) },
      }),
    } as any;

    const builder = new ProverClaimBatchBuilder({
      pool,
      portals: [makePortal(context), makePortal(contextB)],
      priceOracle,
      getEffectiveGasPriceWei,
      binding: {} as any,
      discoverer: { discover: () => Promise.resolve([claimA, claimB]) } as any,
      publisher: { publish } as any,
      store: { setLastProcessedCheckpoint } as any,
      minBatchProfit: 0n,
      batchGasLimit: 10_000_000n,
      maxClaimGasPriceWei: maxUint256,
      senderAddress: EthAddress.random(),
    });

    await builder.onRange(range);

    // Only portal A's claim publishes; portal B's failure is contained.
    expect(publishedTips()).toEqual([[3_000_000n]]);

    confirmedResolvers.forEach(r => r.resolve());
    await builder.stop();
    expect(setLastProcessedCheckpoint).toHaveBeenCalledWith(lastCheckpoint);
  });

  it('waits to discover, publish, or persist until the gas price drops below the ceiling', async () => {
    const claims = [makeClaim(3_000_000n, 1)];
    let price = 100n;
    const builder = build(claims, 50_000n, undefined, new Set(), new Set(), {
      maxClaimGasPriceWei: 10n,
      gasPricePollIntervalMs: 1,
      getEffectiveGasPriceWei: () => Promise.resolve(price),
    });

    const pending = builder.onRange(range);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(publish).not.toHaveBeenCalled();
    expect(setLastProcessedCheckpoint).not.toHaveBeenCalled();

    price = 10n;
    await pending;
    expect(publishedTips()).toEqual([[3_000_000n]]);

    confirmedResolvers.forEach(r => r.resolve());
    await builder.stop();
    expect(setLastProcessedCheckpoint).toHaveBeenCalledWith(lastCheckpoint);
  });

  it('rejects onRange when stopped while waiting for affordable gas, persisting nothing', async () => {
    const claims = [makeClaim(3_000_000n, 1)];
    const builder = build(claims, 50_000n, undefined, new Set(), new Set(), {
      maxClaimGasPriceWei: 10n,
      gasPricePollIntervalMs: 60_000,
      getEffectiveGasPriceWei: () => Promise.resolve(100n),
    });

    const pending = builder.onRange(range);
    await new Promise(setImmediate);
    await builder.stop();

    await expect(pending).rejects.toThrow(/stopped while waiting/);
    expect(publish).not.toHaveBeenCalled();
    expect(setLastProcessedCheckpoint).not.toHaveBeenCalled();
  });

  it('goes fatal on a rejected confirmation: onFatal once, no persist, next onRange rejects', async () => {
    const onFatal = jest.fn();
    const claims = [makeClaim(3_000_000n, 1)];
    const builder = build(claims, 50_000n, onFatal);

    await builder.onRange(range);
    confirmedResolvers[0].reject(new Error('reorged out or reverted'));
    await builder.stop();

    expect(onFatal).toHaveBeenCalledTimes(1);
    expect(setLastProcessedCheckpoint).not.toHaveBeenCalled();
    await expect(builder.onRange(range)).rejects.toThrow(/reorged out or reverted/);
  });
});
