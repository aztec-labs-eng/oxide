import { minBigint } from '@aztec/foundation/bigint';
import { EthAddress } from '@aztec/foundation/eth-address';

import { OperationExecutorAbi } from '@oxide/l1-contracts';
import { LegacyOperationExecutorAbi } from '@oxide/l1-contracts/legacy_operation_executor.js';
import { MAX_PRIORITY_FEE_WEI } from '@oxide/oxide-lib/oxide_constants.gen.js';

import {
  type Address,
  type FeeValuesEIP1559,
  type Hex,
  type PublicClient,
  type StateOverride,
  getAbiItem,
  toFunctionSelector,
} from 'viem';

import { readUsdPerEth, weiToUSD } from './eth_usd_price_feed.js';

/**
 * The most calldata gas that a `uint256` argument adds when it changes from zero to a nonzero value: 32 bytes at 16
 * gas instead of 4.
 */
export const UINT256_EXTRA_CALLDATA_GAS = 32n * (16n - 4n);

/** One ETH in wei: the amount whose payout-token value is the executor's `tokenWeiPerEth`. */
export const WEI_PER_ETH = 10n ** 18n;

/**
 * Percentage by which the transaction's fee ceiling allows the latest base fee to increase before inclusion. One block
 * can raise the base fee by at most 12.5%, so 100% covers about six rising blocks.
 */
export const MAX_FEE_HEADROOM_PERCENT = 100n;

/**
 * The fee ceiling headroom, in basis points, at which relayer v2 prices an operation by default. Relayer v2 is the
 * relayer of `minPayout` executors.
 */
export const MIN_PAYOUT_EXECUTOR_MAX_FEE_HEADROOM_BPS = 625n;

/**
 * The ETH balance a simulation gives its sender. It covers any gas charge, and it stays far below `maxUint256` so ETH
 * that the operation pays to the sender cannot overflow it: revm clients (Reth, anvil) revert such a transfer.
 */
export const SIMULATED_SENDER_BALANCE = 2n ** 128n;

/**
 * How an `OperationExecutor` checks the payout. A `gasCost` executor takes `gasToCover` and `tokenWeiPerEth`, and
 * requires the gas cost at the gas price that the transaction pays. A `minPayout` executor, from older deployments,
 * takes only `minPayout`, so its relayer prices the gas into `minPayout` at the fee ceiling.
 */
export type OperationExecutorKind = 'gasCost' | 'minPayout';

/** The block that prices a quote: its fee values, its simulations and its gas estimate. */
export interface L1OperationQuoteBlock {
  number: bigint;
  baseFeePerGas: bigint | null;
}

/** The dispatcher's `PUSH4 <selector>` of each kind's `execute`, as bytecode hex. */
const EXECUTE_SELECTOR_PUSH: Record<OperationExecutorKind, string> = {
  gasCost: `63${toFunctionSelector(getAbiItem({ abi: OperationExecutorAbi, name: 'execute' })).slice(2)}`,
  minPayout: `63${toFunctionSelector(getAbiItem({ abi: LegacyOperationExecutorAbi, name: 'execute' })).slice(2)}`,
};

/**
 * The kind of the executor at `executor`, read from the `execute` selector that its code dispatches. Throws for an
 * address without code, a proxy, or code that dispatches neither selector or both.
 */
export async function readOperationExecutorKind(
  client: Pick<PublicClient, 'getCode'>,
  executor: Address,
): Promise<OperationExecutorKind> {
  const code = (await client.getCode({ address: executor }))?.slice(2).toLowerCase() ?? '';
  const kinds = (Object.keys(EXECUTE_SELECTOR_PUSH) as OperationExecutorKind[]).filter(kind =>
    hasByteAligned(code, EXECUTE_SELECTOR_PUSH[kind]),
  );
  if (kinds.length !== 1) {
    throw new Error(`${executor} does not dispatch exactly one known OperationExecutor execute selector`);
  }
  return kinds[0];
}

/**
 * The gas cost that `OperationExecutor.execute` requires, in payout-token units. A copy of its
 * `Math.mulDiv(_gasToCover * tx.gasprice, _tokenWeiPerEth, 1e18, Math.Rounding.Ceil)`.
 */
export function gasCostInToken(gasToCover: bigint, gasPrice: bigint, tokenWeiPerEth: bigint): bigint {
  return (gasToCover * gasPrice * tokenWeiPerEth + WEI_PER_ETH - 1n) / WEI_PER_ETH;
}

/** `gasCostInToken` at the gas price that the transaction pays if the base fee holds: the base fee plus the tip. */
export function gasCostAtQuotePrice(
  gasToCover: bigint,
  quoteBlock: L1OperationQuoteBlock,
  feeValues: FeeValuesEIP1559,
  tokenWeiPerEth: bigint,
): bigint {
  return gasCostInToken(gasToCover, baseFeeOf(quoteBlock) + feeValues.maxPriorityFeePerGas, tokenWeiPerEth);
}

/** The fee values for an operation through an executor of `executorKind`, which sets the headroom. */
export async function estimateL1OperationFeeValues(
  client: Pick<PublicClient, 'getBlock' | 'estimateMaxPriorityFeePerGas'>,
  quoteBlock?: L1OperationQuoteBlock,
  executorKind: OperationExecutorKind = 'gasCost',
): Promise<FeeValuesEIP1559> {
  const [block, estimatedPriorityFeePerGas] = await Promise.all([
    quoteBlock ?? client.getBlock({ blockTag: 'latest' }),
    client.estimateMaxPriorityFeePerGas(),
  ]);
  const maxPriorityFeePerGas = minBigint(estimatedPriorityFeePerGas, MAX_PRIORITY_FEE_WEI);
  const maxBaseFeePerGas =
    executorKind === 'gasCost'
      ? (baseFeeOf(block) * (100n + MAX_FEE_HEADROOM_PERCENT)) / 100n
      : (baseFeeOf(block) * (10_000n + MIN_PAYOUT_EXECUTOR_MAX_FEE_HEADROOM_BPS)) / 10_000n;
  return { maxFeePerGas: maxBaseFeePerGas + maxPriorityFeePerGas, maxPriorityFeePerGas };
}

export interface SimulateL1OperationArgs {
  /** The `OperationExecutor` that the operation goes through. */
  executor: Address;
  /** The kind of `executor`. `gasCost` when omitted. */
  executorKind?: OperationExecutorKind;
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
 * Simulates `execute` with `eth_simulateV1` on top of the quote block, at the base fee of that block and with the
 * given fees. A `gasCost` executor runs it with zero `gasToCover` and `tokenWeiPerEth`. Returns the call result and
 * `gasToCover`: the gas used, plus the calldata gas of the nonzero arguments in the sent transaction (`gasToCover` and
 * `tokenWeiPerEth` on a `gasCost` executor, `minPayout` on a `minPayout` executor).
 */
export async function simulateL1Operation(
  client: Pick<PublicClient, 'getBlock' | 'simulateBlocks'>,
  args: SimulateL1OperationArgs,
) {
  const {
    executor,
    executorKind = 'gasCost',
    sender,
    operation,
    feeValues,
    minPayout = 0n,
    stateOverrides = [],
  } = args;
  const quoteBlock = args.quoteBlock ?? (await client.getBlock({ blockTag: 'latest' }));
  const baseFeePerGas = baseFeeOf(quoteBlock);
  const execute =
    executorKind === 'gasCost'
      ? ({
          abi: OperationExecutorAbi,
          functionName: 'execute',
          args: [operation.target, operation.calldata, operation.payoutToken, minPayout, 0n, 0n],
        } as const)
      : ({
          abi: LegacyOperationExecutorAbi,
          functionName: 'execute',
          args: [operation.target, operation.calldata, operation.payoutToken, minPayout],
        } as const);
  const [block] = await client.simulateBlocks({
    blockNumber: quoteBlock.number,
    blocks: [
      {
        // Keep the base fee consistent with gas estimation.
        blockOverrides: { baseFeePerGas },
        stateOverrides: [{ address: sender, balance: SIMULATED_SENDER_BALANCE }, ...stateOverrides],
        calls: [{ to: executor, ...execute, from: sender, ...feeValues }],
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
    gasToCover: call.gasUsed + extraCalldataGas(executorKind),
  };
}

/**
 * The least payout for which the relayer executes `operation` now. Through a `gasCost` executor, it is the gas at the
 * quote price, the base fee of the latest block plus the tip. Through a `minPayout` executor, it is the gas at the fee
 * ceiling of relayer v2's default headroom. The relayer accepts only an operation whose `payoutToken` is the
 * 18-decimal USD underlying of its portal, so `minPayout` is an amount of that token.
 *
 * Reads the executor kind from the executor's code unless `executorKind` is given. Requires `payout` in the simulation
 * so an inner failure cannot reduce the gas cost. Throws on simulation failure. Returns `minPayout` in 18-decimal USD,
 * gas used after refunds, the fees, the ETH/USD feed answer with 8 decimals, and the executor kind.
 */
export async function quoteL1Operation(
  client: Pick<
    PublicClient,
    'getBlock' | 'getCode' | 'estimateMaxPriorityFeePerGas' | 'simulateBlocks' | 'readContract'
  >,
  args: Omit<SimulateL1OperationArgs, 'feeValues' | 'minPayout' | 'quoteBlock'> & {
    payout: bigint;
    ethUsdFeed: Address;
  },
) {
  const { payout, ethUsdFeed, ...simulation } = args;
  const { quoteBlock, executorKind, feeValues, usdPerEth } = await readQuoteInputs(client, {
    ...simulation,
    ethUsdFeed,
  });
  const result = await simulateL1Operation(client, {
    ...simulation,
    executorKind,
    feeValues,
    minPayout: payout,
    quoteBlock,
  });
  if (result.status === 'failure') {
    throw new Error(`L1 operation simulation failed: ${result.error.message}`);
  }
  return {
    ...feeValues,
    gasUsed: result.gasUsed,
    baseFeePerGas: result.baseFeePerGas,
    usdPerEth,
    executorKind,
    minPayout: gasCost(executorKind, result.gasToCover, quoteBlock, feeValues, usdPerEth),
  };
}

/**
 * `quoteL1Operation` for an operation that cannot be simulated yet, at `gasUsed`: the gas after refunds that `execute`
 * uses through `executor` when the arguments of the gas cost are zero. The gas of a sent transaction is more, so a quote
 * from a receipt is high.
 */
export async function quoteL1OperationGas(
  client: Pick<PublicClient, 'getBlock' | 'getCode' | 'estimateMaxPriorityFeePerGas' | 'readContract'>,
  args: { executor: Address; executorKind?: OperationExecutorKind; gasUsed: bigint; ethUsdFeed: Address },
) {
  const { quoteBlock, executorKind, feeValues, usdPerEth } = await readQuoteInputs(client, args);
  const gasToCover = args.gasUsed + extraCalldataGas(executorKind);
  return {
    ...feeValues,
    gasUsed: args.gasUsed,
    baseFeePerGas: baseFeeOf(quoteBlock),
    usdPerEth,
    executorKind,
    minPayout: gasCost(executorKind, gasToCover, quoteBlock, feeValues, usdPerEth),
  };
}

async function readQuoteInputs(
  client: Pick<PublicClient, 'getBlock' | 'getCode' | 'estimateMaxPriorityFeePerGas' | 'readContract'>,
  args: { executor: Address; executorKind?: OperationExecutorKind; ethUsdFeed: Address },
) {
  const [quoteBlock, executorKind] = await Promise.all([
    client.getBlock({ blockTag: 'latest' }),
    args.executorKind ?? readOperationExecutorKind(client, args.executor),
  ]);
  const [feeValues, usdPerEth] = await Promise.all([
    estimateL1OperationFeeValues(client, quoteBlock, executorKind),
    readUsdPerEth(client, EthAddress.fromString(args.ethUsdFeed)),
  ]);
  return { quoteBlock, executorKind, feeValues, usdPerEth };
}

/** The relayer's gas cost in 18-decimal USD: relayer v2 prices a `minPayout` executor's gas at the fee ceiling. */
function gasCost(
  executorKind: OperationExecutorKind,
  gasToCover: bigint,
  quoteBlock: L1OperationQuoteBlock,
  feeValues: FeeValuesEIP1559,
  usdPerEth: bigint,
): bigint {
  return executorKind === 'gasCost'
    ? gasCostAtQuotePrice(gasToCover, quoteBlock, feeValues, weiToUSD(WEI_PER_ETH, usdPerEth))
    : weiToUSD(gasToCover * feeValues.maxFeePerGas, usdPerEth);
}

function extraCalldataGas(executorKind: OperationExecutorKind): bigint {
  return executorKind === 'gasCost' ? 2n * UINT256_EXTRA_CALLDATA_GAS : UINT256_EXTRA_CALLDATA_GAS;
}

/** Whether `hex` holds `needle` at a byte boundary. */
function hasByteAligned(hex: string, needle: string): boolean {
  for (let i = hex.indexOf(needle); i !== -1; i = hex.indexOf(needle, i + 1)) {
    if (i % 2 === 0) {
      return true;
    }
  }
  return false;
}

function baseFeeOf(block: L1OperationQuoteBlock): bigint {
  if (block.baseFeePerGas === null) {
    throw new Error(`L1 block ${block.number} has no base fee`);
  }
  return block.baseFeePerGas;
}
