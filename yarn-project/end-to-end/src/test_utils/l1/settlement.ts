import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import { OperationExecutorAbi, TestERC20Abi } from '@oxide/l1-contracts';
import { DEFAULT_MAX_FEE_HEADROOM_PERCENT, gasFloorPayout } from '@oxide/oxide-client/l1_operation_quote.js';

import { expect } from '@jest/globals';
import {
  type Address,
  type Hex,
  type Transaction,
  type TransactionReceipt,
  decodeFunctionData,
  parseEventLogs,
} from 'viem';

import { FEED_DECIMALS } from './price_feed_stub.js';

/**
 * The relayer's fee ceiling is the base fee plus this headroom, in basis points, plus the tip. It does not change the
 * floor.
 */
export const MAX_FEE_HEADROOM_BPS = BigInt(Math.round(DEFAULT_MAX_FEE_HEADROOM_PERCENT * 100));

/** The gas of any L1 transaction, before its calldata and execution. */
export const INTRINSIC_TX_GAS = 21_000n;

/**
 * A relayer's settlement of an L1 operation through the OperationExecutor. Amounts are in the payout token, an
 * 18-decimal token pegged 1:1 to USD.
 */
export interface Settlement {
  receipt: TransactionReceipt;
  /** The settlement tx. It carries the fee ceiling and the priority fee that the relayer bid. */
  tx: Transaction;
  /** The base fee of the block that included the settlement. */
  baseFeePerGas: bigint;
  /** What the executor forwarded to the relayer: the user's share and the subsidy. */
  payout: bigint;
  /** What the subsidy paid into the executor. It is 0 when no subsidy paid. */
  subsidyPaid: bigint;
  /**
   * The floor that the executor enforced: the relayer's gas units priced at the gas price that the settlement paid, or
   * the relayer's minimum payout if that is higher.
   */
  minPayout: bigint;
}

/** The settlements in which `executor` paid `relayer` in `token`, from block `fromBlock` on. */
export async function findSettlementHashes(
  l1Client: ExtendedViemWalletClient,
  {
    token,
    executor,
    relayer,
    fromBlock,
  }: { token: Address; executor: EthAddress; relayer: EthAddress; fromBlock: bigint },
): Promise<Hex[]> {
  const payouts = await l1Client.getContractEvents({
    address: token,
    abi: TestERC20Abi,
    eventName: 'Transfer',
    args: { from: executor.toString() as Address, to: relayer.toString() as Address },
    fromBlock,
  });
  return payouts.map(({ transactionHash }) => transactionHash);
}

/** Reads the settlement `hash`: its receipt, its fees, the payout to `relayer`, and the share that `subsidy` paid. */
export async function readSettlement(
  l1Client: ExtendedViemWalletClient,
  hash: Hex,
  {
    token,
    executor,
    relayer,
    subsidy,
  }: { token: Address; executor: EthAddress; relayer: EthAddress; subsidy?: EthAddress },
): Promise<Settlement> {
  const receipt = await l1Client.getTransactionReceipt({ hash });
  const tx = await l1Client.getTransaction({ hash });
  const { baseFeePerGas } = await l1Client.getBlock({ blockNumber: receipt.blockNumber });

  const { functionName, args } = decodeFunctionData({ abi: OperationExecutorAbi, data: tx.input });
  if (functionName !== 'executeWithGasFloor') {
    throw new Error(`settlement ${hash} calls ${functionName}, not executeWithGasFloor`);
  }
  const [, , , minPayout, gasUnits, tokenWeiPerEth] = args;
  const gasFloor = gasFloorPayout(gasUnits, receipt.effectiveGasPrice, tokenWeiPerEth);

  const transfers = parseEventLogs({ abi: TestERC20Abi, eventName: 'Transfer', logs: receipt.logs }).filter(
    log => log.address.toLowerCase() === token.toLowerCase(),
  );
  const sum = (from: EthAddress, to: EthAddress) =>
    transfers
      .filter(
        ({ args }) =>
          args.from.toLowerCase() === from.toString().toLowerCase() &&
          args.to.toLowerCase() === to.toString().toLowerCase(),
      )
      .reduce((total, { args }) => total + args.value, 0n);

  return {
    receipt,
    tx,
    baseFeePerGas: baseFeePerGas!,
    payout: sum(executor, relayer),
    subsidyPaid: subsidy ? sum(subsidy, executor) : 0n,
    minPayout: minPayout > gasFloor ? minPayout : gasFloor,
  };
}

/** What the gas of `settlement` cost the relayer, in the payout token, at the feed answer `ethUsdAnswer`. */
export function gasCostOf({ receipt }: Settlement, ethUsdAnswer: bigint): bigint {
  return (receipt.gasUsed * receipt.effectiveGasPrice * ethUsdAnswer) / 10n ** BigInt(FEED_DECIMALS);
}

/**
 * Expects `relayer` to have sent `settlement` with a floor that covers its real gas, and to have been paid at least that
 * floor. The executor enforces the gas units that the relayer sends, at the gas price that the settlement paid, so a
 * floor below the gas would let a payout that changes at execution leave the relayer at a loss. `ethUsdAnswer` is the
 * feed answer that the settlement was priced at.
 */
export function expectSettlementPaysItsGas(settlement: Settlement, relayer: EthAddress, ethUsdAnswer: bigint): void {
  expect(settlement.receipt.status).toBe('success');
  expect(settlement.receipt.from.toLowerCase()).toBe(relayer.toString().toLowerCase());
  expect(settlement.minPayout).toBeGreaterThanOrEqual(gasCostOf(settlement, ethUsdAnswer));
  expect(settlement.payout).toBeGreaterThanOrEqual(settlement.minPayout);
}

/**
 * A lower bound of the relayer's floor for an operation that uses `gas`, quoted at `baseFeePerGas` and the feed answer
 * `ethUsdAnswer`. The relayer prices its floor at the base fee plus its priority fee. This bound leaves out the
 * priority fee.
 */
export function floorAtLeast(gas: bigint, baseFeePerGas: bigint, ethUsdAnswer: bigint): bigint {
  return (gas * baseFeePerGas * ethUsdAnswer) / 10n ** BigInt(FEED_DECIMALS);
}
