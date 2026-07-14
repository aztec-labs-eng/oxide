import type { Hex, TransactionReceipt } from 'viem';

import { waitForRpcHead } from './rpc_head.js';

/** Trailing arg to every contract write method. `waitForReceipt: true` blocks on a confirmed receipt. */
export interface WriteOptions {
  waitForReceipt?: boolean;
}

/** Base return shape of write methods; `receipt` is set only with `waitForReceipt`. Methods that decode events from
 *  the receipt extend this, with the event `undefined` whenever `receipt` is. */
export interface ContractWriteResult {
  txHash: Hex;
  receipt: TransactionReceipt | undefined;
}

/** Method syntax keeps `PublicClient` and `ExtendedViemWalletClient` assignable despite differing viem generics. */
export interface ReceiptClient {
  waitForTransactionReceipt(args: { hash: Hex }): Promise<TransactionReceipt>;
  getBlockNumber(args?: { cacheTime?: number }): Promise<bigint>;
}

/** Without `waitForReceipt`, returns just the tx hash. With it, awaits the receipt, throws on revert, and waits for
 *  the RPC head to reach the receipt's block so follow-up reads see the written state (see `waitForRpcHead`). */
export async function maybeWaitForReceipt(
  client: ReceiptClient,
  txHash: Hex,
  options: WriteOptions,
): Promise<ContractWriteResult> {
  if (!options.waitForReceipt) {
    return { txHash, receipt: undefined };
  }
  const receipt = await client.waitForTransactionReceipt({ hash: txHash });
  if (receipt.status !== 'success') {
    throw new Error(`L1 tx ${txHash} reverted in block ${receipt.blockNumber}`);
  }
  await waitForRpcHead(client, receipt.blockNumber);
  return { txHash, receipt };
}
