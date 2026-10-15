import { type Hash, type PublicClient, type TransactionReceipt, TransactionReceiptNotFoundError } from 'viem';

// Waits for a transaction's receipt. Behind a load-balanced RPC, a node that has not seen the transaction's block
// yet answers "receipt not found", and viem's waitForTransactionReceipt can give up on that answer; here it only
// means "not yet", until the timeout.
export async function waitForReceipt(client: PublicClient, hash: Hash, timeoutMs = 600_000): Promise<TransactionReceipt> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await client.getTransactionReceipt({ hash });
    } catch (error) {
      if (!(error instanceof TransactionReceiptNotFoundError) || Date.now() > deadline) throw error;
    }
    await new Promise(resolve => setTimeout(resolve, 4_000));
  }
}
