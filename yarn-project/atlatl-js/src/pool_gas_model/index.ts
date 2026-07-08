import { MAX_CHECKPOINTS_PER_EPOCH } from '@aztec/constants';

import { PoolAbi } from '@oxide/l1-contracts';
import { RewardContext, RewardFloors, toProverClaimArgs, toRewardContextArgs } from '@oxide/l1-contracts/pool.js';

import { type Hex, encodeFunctionData, hexToBytes } from 'viem';

import * as config from './config.js';

export * from './config.js';

/** A 20-byte all-non-zero address. */
const NON_ZERO_ADDRESS: Hex = `0x${'ff'.repeat(20)}`;
/** A 32-byte all-non-zero word. */
const NON_ZERO_HASH: Hex = `0x${'ff'.repeat(32)}`;

const CALLDATA_NON_ZERO_BYTE_GAS = 16n;
const CALLDATA_ZERO_BYTE_GAS = 4n;
/** EIP-2028 calldata gas of a byte string: 16 per non-zero byte, 4 per zero byte. */
export function eip2028CalldataGas(data: Hex): bigint {
  let gas = 0n;
  for (const byte of hexToBytes(data)) {
    gas += byte === 0 ? CALLDATA_ZERO_BYTE_GAS : CALLDATA_NON_ZERO_BYTE_GAS;
  }
  return gas;
}

/**
 * Pool-side gas for a batch on a rail: the Pool's per-tx base + per-op loop overhead (execution) plus the
 * calldata gas of everything in the batch call except each op's `processData` / `claimData` — those bytes
 * are priced by the portal model.
 */
export function poolBatchGas(
  contexts: RewardContext[],
  opts: { allowingSkip: boolean; forProver: boolean; floors: RewardFloors },
): bigint {
  const itemCount = BigInt(contexts.length);
  const base = opts.forProver
    ? opts.allowingSkip
      ? config.poolProverSkipBatchBaseGas
      : config.poolProverStrictBatchBaseGas
    : opts.allowingSkip
      ? config.poolProcessorSkipBatchBaseGas
      : config.poolProcessorStrictBatchBaseGas;
  const perItem = opts.forProver
    ? opts.allowingSkip
      ? config.poolProverSkipPerItemGas
      : config.poolProverStrictPerItemGas
    : opts.allowingSkip
      ? config.poolProcessorSkipPerItemGas
      : config.poolProcessorStrictPerItemGas;
  return base + perItem * itemCount + eip2028CalldataGas(encodePoolCall(contexts, opts));
}

/** The Pool batch call encoded with empty per-op `processData` / `claimData`. */
function encodePoolCall(
  contexts: RewardContext[],
  opts: { allowingSkip: boolean; forProver: boolean; floors: RewardFloors },
): Hex {
  if (opts.forProver) {
    const claims = contexts.map(subsidyContext => {
      const path: Hex[] = Array.from({ length: Number(subsidyContext.pathLength) }, () => NON_ZERO_HASH);
      return toProverClaimArgs({
        claimData: '0x',
        path,
        // `proofLength` is 1..MAX: one non-zero byte, so price it as such rather than as zero.
        proofLength: BigInt(MAX_CHECKPOINTS_PER_EPOCH),
        subsidyContext,
      });
    });
    return encodeFunctionData({
      abi: PoolAbi,
      functionName: opts.allowingSkip ? 'processProverClaimsAllowingSkip' : 'processProverClaims',
      args: [NON_ZERO_ADDRESS, NON_ZERO_ADDRESS, NON_ZERO_ADDRESS, claims, opts.floors],
    });
  }
  const withdrawals = contexts.map(ctx => ({ processData: '0x' as Hex, subsidyContext: toRewardContextArgs(ctx) }));
  return encodeFunctionData({
    abi: PoolAbi,
    functionName: opts.allowingSkip ? 'processWithdrawalsAllowingSkip' : 'processWithdrawals',
    args: [NON_ZERO_ADDRESS, NON_ZERO_ADDRESS, withdrawals, opts.floors],
  });
}
