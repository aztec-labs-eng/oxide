import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';

import { OperationExecutorAbi, TestERC20Abi } from '@oxide/l1-contracts';
import { MAX_FEE_HEADROOM_PERCENT, gasCostInToken } from '@oxide/oxide-client/l1_operation_quote.js';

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

/** The relayer's fee ceiling is the base fee plus this headroom, in basis points, plus the tip. */
export const MAX_FEE_HEADROOM_BPS = MAX_FEE_HEADROOM_PERCENT * 100n;

/** The gas of any L1 transaction, before its calldata and execution. */
export const INTRINSIC_TX_GAS = 21_000n;

/**
 * A relayer transaction: one call to `OperationExecutor.execute` that executes an L1 operation. Amounts are in the
 * payout token, an 18-decimal token pegged 1:1 to USD.
 */
export interface RelayerTransaction {
  receipt: TransactionReceipt;
  /** The transaction. It carries the fee ceiling and the priority fee that the relayer bid. */
  tx: Transaction;
  /** The base fee of the block that included the transaction. */
  baseFeePerGas: bigint;
  /** What the executor forwarded to the relayer: the user's share and the subsidy. */
  payout: bigint;
  /** What the subsidy paid into the executor. It is 0 when no subsidy paid. */
  subsidyPaid: bigint;
  requiredPayout: bigint;
  /** The `gasToCover` that the relayer sent to the executor: the gas that the executor requires the payout to cover. */
  gasToCover: bigint;
  /** The `tokenWeiPerEth` that the relayer sent to the executor: the price at which the executor values that gas. */
  tokenWeiPerEth: bigint;
}

/** The relayer transactions in which `executor` paid `relayer` in `token`, from block `fromBlock` on. */
export async function findRelayerTransactionHashes(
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

/**
 * Reads the relayer transaction `hash`: its receipt, its fees, the payout to `relayer`, and the share that `subsidy`
 * paid.
 */
export async function readRelayerTransaction(
  l1Client: ExtendedViemWalletClient,
  hash: Hex,
  {
    token,
    executor,
    relayer,
    subsidy,
  }: { token: Address; executor: EthAddress; relayer: EthAddress; subsidy?: EthAddress },
): Promise<RelayerTransaction> {
  const receipt = await l1Client.getTransactionReceipt({ hash });
  const tx = await l1Client.getTransaction({ hash });
  const { baseFeePerGas } = await l1Client.getBlock({ blockNumber: receipt.blockNumber });

  const { functionName, args } = decodeFunctionData({ abi: OperationExecutorAbi, data: tx.input });
  if (functionName !== 'execute') {
    throw new Error(`relayer transaction ${hash} calls ${functionName}, not execute`);
  }
  const [, , , minPayout, gasToCover, tokenWeiPerEth] = args;
  const gasCost = gasCostInToken(gasToCover, receipt.effectiveGasPrice, tokenWeiPerEth);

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
    requiredPayout: minPayout > gasCost ? minPayout : gasCost,
    gasToCover,
    tokenWeiPerEth,
  };
}

/** What the gas of `relayerTx` cost the relayer, in the payout token, at the feed answer `ethUsdAnswer`. */
export function gasCostOf({ receipt }: RelayerTransaction, ethUsdAnswer: bigint): bigint {
  return (receipt.gasUsed * receipt.effectiveGasPrice * ethUsdAnswer) / 10n ** BigInt(FEED_DECIMALS);
}

/** Expects `relayer` to have sent `relayerTx`, and its required payout to cover the gas that it paid. */
export function expectRelayerTransactionPaysItsGas(
  relayerTx: RelayerTransaction,
  relayer: EthAddress,
  ethUsdAnswer: bigint,
): void {
  expect(relayerTx.receipt.status).toBe('success');
  expect(relayerTx.receipt.from.toLowerCase()).toBe(relayer.toString().toLowerCase());
  expect(relayerTx.requiredPayout).toBeGreaterThanOrEqual(gasCostOf(relayerTx, ethUsdAnswer));
  expect(relayerTx.payout).toBeGreaterThanOrEqual(relayerTx.requiredPayout);
}

/** The cost of `gas` at `baseFeePerGas`, in DAI at the feed answer `ethUsdAnswer`. */
export function gasCostInDAI(gas: bigint, baseFeePerGas: bigint, ethUsdAnswer: bigint): bigint {
  return (gas * baseFeePerGas * ethUsdAnswer) / 10n ** BigInt(FEED_DECIMALS);
}
