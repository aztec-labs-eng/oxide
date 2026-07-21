import { BlockNumber, CheckpointNumber, EpochNumber } from '@aztec/foundation/branded-types';
import { EthAddress } from '@aztec/foundation/eth-address';
import { TxHash } from '@aztec/stdlib/tx';

import { describe, expect, it } from '@jest/globals';

import { ClaimPolicy, DiscoveredClaim, ProverPortalConfig } from '../prover_claim_lib/index.js';
import { portalId } from '../types.js';
import { EpochProfitTracker } from './epoch_profit_tracker.js';

// Identity price oracle: token/native prices pass through, so profit is exactly tip - gas.
const priceOracle = {
  getGasCost: (g: bigint) => Promise.resolve(g),
  getBaseFee: () => Promise.resolve(0n),
  getNativeTokenPrice: (c: bigint) => Promise.resolve(c),
  getTokenPrice: (_t: EthAddress, amt: bigint) => Promise.resolve(amt),
} as any;

const zeroPolicy: ClaimPolicy = {
  minClaimReward: 0n,
  minBatchReward: 0n,
  minClaimProfit: 0n,
  minClaimProfitMarginBps: 0n,
  minBatchProfit: 0n,
  minBatchProfitMarginBps: 0n,
};

describe('EpochProfitTracker', () => {
  const epoch = EpochNumber(1);
  const checkpoints = [{ number: CheckpointNumber(1) }, { number: CheckpointNumber(2) }] as any;

  const makePortal = (quoteBatch: () => Promise<{ subsidy: bigint }>): ProverPortalConfig =>
    ({
      context: {
        l1Portal: EthAddress.random(),
        token: EthAddress.random(),
        subsidyManager: EthAddress.random(),
      },
      adaptor: { buildProverClaims: () => [] },
      subsidyModel: { quoteBatch },
      policy: {},
    }) as any;

  const makeClaim = (portal: ProverPortalConfig, tip: bigint): DiscoveredClaim => ({
    portalId: portalId(portal.context.l1Portal),
    checkpointNumber: CheckpointNumber(1),
    rewardContext: {
      operationSelector: '0x12345678',
      epochNumber: epoch,
      messageLeafIndex: 0n,
      pathLength: 0n,
      tip,
      policyData: '0x',
    },
    txRef: {
      epochNumber: epoch,
      checkpointNumber: CheckpointNumber(1),
      blockNumber: BlockNumber(1),
      txHash: TxHash.random(),
    },
    withdrawalIndex: 0,
    leafId: 0n,
  });

  it('excludes a portal whose subsidy quote fails; the others still price and submit', async () => {
    const healthy = makePortal(() => Promise.resolve({ subsidy: 0n }));
    const broken = makePortal(() => Promise.reject(new Error('WrongPortal')));
    const claims = [makeClaim(healthy, 10_000_000n), makeClaim(broken, 10_000_000n)];

    const tracker = new EpochProfitTracker({
      discoverer: { discover: () => Promise.resolve(claims) } as any,
      pool: {} as any,
      rollup: {} as any,
      portals: [healthy, broken],
      priceOracle,
      defaultClaimPolicy: zeroPolicy,
      rollupSubmitEpochProofGas: 0n,
      batchGasLimit: 10_000_000n,
      minEpochProfit: 0n,
      minEpochProfitMarginBps: 0n,
    });

    const decision = await tracker.evaluate(epoch, checkpoints);

    expect(decision.submit).toBe(true);
    expect(decision.details?.claimCount).toBe(1);
  });
});
