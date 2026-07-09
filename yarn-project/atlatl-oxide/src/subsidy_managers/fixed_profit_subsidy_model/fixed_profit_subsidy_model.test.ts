import { CheckpointNumber, EpochNumber } from '@aztec/foundation/branded-types';
import { EthAddress } from '@aztec/foundation/eth-address';

import type { RewardContext } from '@oxide/l1-contracts/pool.js';
import { encodeWithdrawPolicyData } from '@oxide/oxide-client/atlatl/policy_data.js';
import { WITHDRAW_SELECTOR } from '@oxide/oxide-client/selectors.js';

import { describe, expect, it } from '@jest/globals';

import { FixedProfitSubsidyModel } from './index.js';

const WAD = 10n ** 18n;
const PREMIUM = 7_777n;
const AMOUNT = 100n;

const R1 = EthAddress.fromString('0x1111111111111111111111111111111111111111');
const R2 = EthAddress.fromString('0x2222222222222222222222222222222222222222');

function withdrawCtx(recipient: EthAddress): RewardContext {
  return {
    operationSelector: WITHDRAW_SELECTOR,
    epochNumber: EpochNumber(1),
    checkpointNumber: CheckpointNumber(1),
    messageLeafIndex: 0n,
    pathLength: 0n,
    tip: 0n,
    policyData: encodeWithdrawPolicyData(recipient, AMOUNT),
  };
}

// gasPriceWei=1 + tokenWeiPerEth=WAD + zero tip/profit + huge cap make the quoted subsidy equal the batch's
// total gas in token units, so the recipient cold-write premium is directly observable in `subsidy`. Pool /
// Portal / manager gas are identical across the scenarios below (same selector, path length, count), so any
// subsidy delta is exactly the premium contribution.
const DEFAULT_VOLATILE = { gasPriceCeilingWei: WAD, maxPriorityFeeWei: WAD, tokenWeiPerEth: WAD };

function model(readRecipientBalance: () => Promise<bigint>, volatile = DEFAULT_VOLATILE): FixedProfitSubsidyModel {
  return new FixedProfitSubsidyModel({
    forProver: false,
    batchBaseGas: 0n,
    perItemGas: 0n,
    coldStartGasPremium: 0n,
    zeroBalanceRecipientGasPremium: PREMIUM,
    operationConfigs: new Map([[WITHDRAW_SELECTOR, { fixedProfitToken: 0n, maxSubsidyToken: 10n ** 30n }]]),
    readVolatileState: () => Promise.resolve(volatile),
    readRecipientBalance,
  });
}

// baseFeeWei=0 + maxPriorityFeeWei=WAD leaves the effective price at gasPriceWei (1), so subsidy == totalGas.
const INPUTS = { gasPriceWei: 1n, baseFeeWei: 0n, allowingSkip: false };
const funded = () => Promise.resolve(1n);
const zeroBalance = () => Promise.resolve(0n);

describe('FixedProfitSubsidyModel zero-balance recipient premium', () => {
  it('charges one premium per distinct zero-balance recipient', async () => {
    const baseline = await model(funded).quoteBatch([withdrawCtx(R1), withdrawCtx(R2)], INPUTS);
    const distinct = await model(zeroBalance).quoteBatch([withdrawCtx(R1), withdrawCtx(R2)], INPUTS);
    expect(distinct.subsidy - baseline.subsidy).toBe(2n * PREMIUM);
  });

  it('charges no premium for a duplicate zero-balance recipient, matching the on-chain under-coverage', async () => {
    // The manager tests `balanceOf(recipient) == amount` post-settlement; a recipient appearing twice ends up
    // holding the summed amount, which equals neither op's amount, so neither op earns the premium.
    const baseline = await model(funded).quoteBatch([withdrawCtx(R1), withdrawCtx(R2)], INPUTS);
    const duplicate = await model(zeroBalance).quoteBatch([withdrawCtx(R1), withdrawCtx(R1)], INPUTS);
    expect(duplicate.subsidy - baseline.subsidy).toBe(0n);
  });
});

describe('FixedProfitSubsidyModel gas price cap', () => {
  // With zero tip/profit and tokenWeiPerEth=WAD, the subsidy is `totalGas * effectiveGasPrice`, and totalGas is
  // identical across these quotes (same single context, funded recipient), so subsidy tracks the price directly.
  const ctx = [withdrawCtx(R1)];
  const nonBinding = DEFAULT_VOLATILE; // ceiling + maxPriorityFee both WAD

  it('reimburses basefee in full plus a capped priority fee', async () => {
    // tx price 10 exceeds basefee(3) + maxPriorityFee(2) = 5, and 5 is under the WAD ceiling.
    const capped = model(funded, { gasPriceCeilingWei: WAD, maxPriorityFeeWei: 2n, tokenWeiPerEth: WAD });
    const cappedQuote = await capped.quoteBatch(ctx, { gasPriceWei: 10n, baseFeeWei: 3n, allowingSkip: false });
    const pricedAt5 = await model(funded, nonBinding).quoteBatch(ctx, {
      gasPriceWei: 5n,
      baseFeeWei: 0n,
      allowingSkip: false,
    });
    const pricedAt10 = await model(funded, nonBinding).quoteBatch(ctx, {
      gasPriceWei: 10n,
      baseFeeWei: 0n,
      allowingSkip: false,
    });
    expect(cappedQuote.subsidy).toBe(pricedAt5.subsidy);
    expect(cappedQuote.subsidy).toBeLessThan(pricedAt10.subsidy);
  });

  it('never prices above the absolute gas-price ceiling even when basefee spikes', async () => {
    // basefee(20) + maxPriorityFee(2) = 22 exceeds the ceiling of 8, so the ceiling binds.
    const capped = model(funded, { gasPriceCeilingWei: 8n, maxPriorityFeeWei: 2n, tokenWeiPerEth: WAD });
    const cappedQuote = await capped.quoteBatch(ctx, { gasPriceWei: 100n, baseFeeWei: 20n, allowingSkip: false });
    const pricedAt8 = await model(funded, nonBinding).quoteBatch(ctx, {
      gasPriceWei: 8n,
      baseFeeWei: 0n,
      allowingSkip: false,
    });
    expect(cappedQuote.subsidy).toBe(pricedAt8.subsidy);
  });
});
