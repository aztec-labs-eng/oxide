import { minBigint } from '@aztec/foundation/bigint';
import { EthAddress } from '@aztec/foundation/eth-address';

import { OperationExecutorAbi } from '@oxide/l1-contracts';
import { MAX_PRIORITY_FEE_WEI } from '@oxide/oxide-lib/oxide_constants.gen.js';

import type { Address, FeeValuesEIP1559, Hex, PublicClient, StateOverride } from 'viem';

import { readUsdPerEth, weiToUSD } from './eth_usd_price_feed.js';

/**
 * Gas to add to an executor gas estimate or the gas used in a simulation of `execute` without a gas floor, when the
 * sent call changes only `minPayout`. The sent `minPayout` can have more non-zero bytes than the simulated value, which
 * adds at most 32 * (16 - 4) = 384 gas to the calldata.
 */
export const EXECUTOR_MIN_PAYOUT_CALLDATA_GAS = 384n;

/**
 * Gas to add to the gas used of an `execute` simulation without a gas floor before it becomes the gas to cover or the
 * gas limit. The simulation carries zero gas to cover and token price, and the sent transaction carries nonzero ones:
 * up to 64 more non-zero bytes at 12 gas more each, 64 * 12 = 768.
 */
export const EXECUTOR_GAS_FLOOR_CALLDATA_GAS = 768n;

/** One ETH in wei: the amount whose payout-token value is the executor's `tokenWeiPerEth`. */
export const WEI_PER_ETH = 10n ** 18n;

/**
 * Default percentage by which the transaction's fee ceiling allows the latest base fee to increase before inclusion.
 * One block can raise the base fee by at most 12.5%, so 100% covers about six rising blocks. The transaction pays the
 * base fee of its block plus its tip, not the ceiling, and the executor prices the payout floor at that price, so the
 * headroom does not raise the floor.
 */
export const DEFAULT_MAX_FEE_HEADROOM_PERCENT = 100;

/**
 * The ETH balance a simulation gives its sender. It covers any gas charge, and it stays far below `maxUint256` so ETH
 * that the operation pays to the sender cannot overflow it: revm clients (Reth, anvil) revert such a transfer.
 */
export const SIMULATED_SENDER_BALANCE = 2n ** 128n;

/** The block that prices a quote: its fee values, its simulations and its gas estimate. */
export interface L1OperationQuoteBlock {
  number: bigint;
  baseFeePerGas: bigint | null;
}

/**
 * The gas floor that `OperationExecutor.execute` enforces: `gasToCover` at `gasPrice`, in payout-token
 * units at `tokenWeiPerEth` (payout-token units per ETH). Rounds up, as the executor does.
 */
export function gasFloorPayout(gasToCover: bigint, gasPrice: bigint, tokenWeiPerEth: bigint): bigint {
  return (gasToCover * gasPrice * tokenWeiPerEth + WEI_PER_ETH - 1n) / WEI_PER_ETH;
}

/**
 * The gas price that an L1 operation pays if the base fee holds: the base fee of the quote block plus the tip. The
 * relayer breaks even at this price.
 */
export function l1OperationQuotePrice(quoteBlock: L1OperationQuoteBlock, feeValues: FeeValuesEIP1559): bigint {
  return (quoteBlock.baseFeePerGas ?? 0n) + feeValues.maxPriorityFeePerGas;
}

/**
 * The fees the relayer signs an L1 operation with. `maxFeePerGas` is the base fee of `quoteBlock` (the latest block
 * when omitted) increased by `headroomPercent`, plus the tip. The headroom applies only to the base fee, because the
 * tip does not change before inclusion. The tip is the `eth_maxPriorityFeePerGas` estimate, capped at
 * `MAX_PRIORITY_FEE_WEI`, the tip that subsidy pays for.
 */
export async function estimateL1OperationFeeValues(
  client: Pick<PublicClient, 'getBlock' | 'estimateMaxPriorityFeePerGas'>,
  headroomPercent: number = DEFAULT_MAX_FEE_HEADROOM_PERCENT,
  quoteBlock?: L1OperationQuoteBlock,
): Promise<FeeValuesEIP1559> {
  const [block, estimatedPriorityFeePerGas] = await Promise.all([
    quoteBlock ?? client.getBlock({ blockTag: 'latest' }),
    client.estimateMaxPriorityFeePerGas(),
  ]);
  const maxPriorityFeePerGas = minBigint(estimatedPriorityFeePerGas, MAX_PRIORITY_FEE_WEI);
  const headroomBps = BigInt(Math.round(headroomPercent * 100));
  const maxBaseFeePerGas = ((block.baseFeePerGas ?? 0n) * (10_000n + headroomBps)) / 10_000n;
  return { maxFeePerGas: maxBaseFeePerGas + maxPriorityFeePerGas, maxPriorityFeePerGas };
}

export interface SimulateL1OperationArgs {
  /** The `OperationExecutor` that the operation goes through. */
  executor: Address;
  /** The account that sends the transaction. The simulation gives it `SIMULATED_SENDER_BALANCE`. */
  sender: Address;
  operation: { target: Address; calldata: Hex; payoutToken: Address };
  feeValues: FeeValuesEIP1559;
  /** The `minPayout` that the executor requires. */
  minPayout?: bigint;
  /** The block to simulate on, at its base fee. The latest block when omitted. */
  quoteBlock?: L1OperationQuoteBlock;
  /**
   * More state for the simulation, for state that the operation needs but that is not on L1 yet. Do not include the
   * sender. (used by zk.money).
   */
  stateOverrides?: StateOverride;
}

/**
 * Simulates `OperationExecutor.execute` with no gas floor, with `eth_simulateV1` on top of the quote block,
 * at the base fee of that block and with the given fees. Returns the call result and the gas to cover of the floor: the
 * gas used, with calldata gas padding.
 */
export async function simulateL1Operation(
  client: Pick<PublicClient, 'getBlock' | 'simulateBlocks'>,
  args: SimulateL1OperationArgs,
) {
  const { executor, sender, operation, feeValues, minPayout = 0n, stateOverrides = [] } = args;
  const quoteBlock = args.quoteBlock ?? (await client.getBlock({ blockTag: 'latest' }));
  const baseFeePerGas = quoteBlock.baseFeePerGas ?? 0n;
  const [block] = await client.simulateBlocks({
    blockNumber: quoteBlock.number,
    blocks: [
      {
        // Keep the base fee consistent with gas estimation.
        blockOverrides: { baseFeePerGas },
        stateOverrides: [{ address: sender, balance: SIMULATED_SENDER_BALANCE }, ...stateOverrides],
        calls: [
          {
            to: executor,
            abi: OperationExecutorAbi,
            functionName: 'execute',
            args: [operation.target, operation.calldata, operation.payoutToken, minPayout, 0n, 0n],
            from: sender,
            ...feeValues,
          },
        ],
      },
    ],
    traceTransfers: true,
    // Without validation, eth_simulateV1 sets BASEFEE to zero, which changes the subsidy payout.
    validation: true,
  });
  const [call] = block.calls;
  if (call.status === 'failure') {
    return call;
  }
  return {
    ...call,
    blockNumber: quoteBlock.number,
    baseFeePerGas,
    gasToCover: call.gasUsed + EXECUTOR_GAS_FLOOR_CALLDATA_GAS,
  };
}

/**
 * The least payout for which the relayer executes `operation` now: its gas at the quote price, the base fee of the
 * latest block plus the tip. The relayer accepts only an operation whose `payoutToken` is the 18-decimal USD underlying
 * of its portal, so `minPayout` is an amount of that token.
 *
 * Requires `payout` in the simulation so an inner failure cannot reduce the gas cost. Throws on simulation failure.
 * Returns `minPayout` in 18-decimal USD, gas used after refunds, the fees, and the ETH/USD feed answer with 8 decimals.
 */
export async function quoteL1Operation(
  client: Pick<PublicClient, 'getBlock' | 'estimateMaxPriorityFeePerGas' | 'simulateBlocks' | 'readContract'>,
  args: Omit<SimulateL1OperationArgs, 'feeValues' | 'minPayout' | 'quoteBlock'> & {
    payout: bigint;
    ethUsdFeed: Address;
    headroomPercent?: number;
  },
) {
  const { payout, ethUsdFeed, headroomPercent, ...simulation } = args;
  const quoteBlock = await client.getBlock({ blockTag: 'latest' });
  const [feeValues, usdPerEth] = await Promise.all([
    estimateL1OperationFeeValues(client, headroomPercent, quoteBlock),
    readUsdPerEth(client, EthAddress.fromString(ethUsdFeed)),
  ]);
  const result = await simulateL1Operation(client, { ...simulation, feeValues, minPayout: payout, quoteBlock });
  if (result.status === 'failure') {
    throw new Error(`L1 operation simulation failed: ${result.error.message}`);
  }
  return {
    ...feeValues,
    gasUsed: result.gasUsed,
    baseFeePerGas: result.baseFeePerGas,
    usdPerEth,
    minPayout: gasFloorPayout(
      result.gasToCover,
      l1OperationQuotePrice(quoteBlock, feeValues),
      weiToUSD(WEI_PER_ETH, usdPerEth),
    ),
  };
}
