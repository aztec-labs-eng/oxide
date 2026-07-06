import type { Hex, PublicClient } from 'viem';

import type { ContractWriteResult, WriteOptions } from './oxide_portal.js';
import { waitForRpcHead } from './rpc_head.js';

export type { ContractWriteResult, WriteOptions } from './oxide_portal.js';

/**
 * Returns immediately with just the tx hash unless `waitForReceipt`, in which case it also awaits the receipt.
 */
export async function maybeWaitForReceipt(
  client: PublicClient,
  txHash: Hex,
  options: WriteOptions,
): Promise<ContractWriteResult> {
  if (!options.waitForReceipt) {
    return { txHash, receipt: undefined };
  }
  const receipt = await client.waitForTransactionReceipt({ hash: txHash });
  await waitForRpcHead(client, receipt.blockNumber);
  return { txHash, receipt };
}
