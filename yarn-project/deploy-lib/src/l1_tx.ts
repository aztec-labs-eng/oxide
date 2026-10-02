import type { ContractWriteResult } from '@oxide/l1-contracts';

/**
 * Wrap an L1 write made with `{ waitForReceipt: true }` and throw if the tx reverted on chain.
 * viem's `waitForTransactionReceipt` returns a receipt for both success and revert — it only throws
 * when the tx never lands. Without this check a revert (e.g. `AlreadyInitialized`, `invalid sig`,
 * `parent cert unverified`) would be silently swallowed and the deploy would march on to the next
 * step with broken state.
 */
export async function expectL1Success<T extends ContractWriteResult>(label: string, call: Promise<T>): Promise<T> {
  const result = await call;
  const status = result.receipt?.status;
  if (status !== 'success') {
    throw new Error(`L1 ${label} reverted (tx=${result.txHash}, status=${status ?? 'no receipt'})`);
  }
  return result;
}
