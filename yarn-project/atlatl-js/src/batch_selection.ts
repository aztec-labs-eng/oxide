/** Candidates in the order selection considers them: highest tip first. */
export function sortByTipDescending<T>(candidates: readonly T[], tipOf: (candidate: T) => bigint): T[] {
  return [...candidates].sort((a, b) => {
    const ta = tipOf(a);
    const tb = tipOf(b);
    return tb > ta ? 1 : tb < ta ? -1 : 0;
  });
}

/**
 * Assemble the largest profitable batch: fill to the item and tx-gas caps, then drop the lowest-tip candidate
 * one at a time until the batch fits the gas cap and clears the profit floor. Shared by the withdrawal batcher
 * and the prover-claim estimator.
 *
 * Returns the batch alongside its final quote, so callers get the authoritative gas/subsidy of the selected set
 * without re-quoting it.
 */
export async function selectProfitableBatch<T>(
  candidates: readonly T[],
  quote: (batch: readonly T[]) => Promise<{ totalGas: bigint; subsidy: bigint }>,
  opts: {
    tipOf: (candidate: T) => bigint;
    // Absent means no item cap — only the gas cap and profitability trim bound the batch.
    maxItemsPerBatch?: number;
    maxBatchGas: bigint;
    isBatchProfitable: (gas: bigint, reward: bigint) => Promise<boolean>;
  },
): Promise<{ batch: T[]; quote: { totalGas: bigint; subsidy: bigint } }> {
  const sorted = sortByTipDescending(candidates, opts.tipOf);

  let batch = sorted.slice(0, Math.max(0, opts.maxItemsPerBatch ?? sorted.length));
  let quoted = await quote(batch);
  let totalTip = batch.reduce((sum, candidate) => sum + opts.tipOf(candidate), 0n);

  // Trim the lowest-tip tail while the batch overshoots the gas cap or misses the profit floor. The gas-cap
  // check is evaluated first and short-circuits, so profitability is only checked on a submittable-size batch.
  while (
    batch.length > 0 &&
    (quoted.totalGas > opts.maxBatchGas || !(await opts.isBatchProfitable(quoted.totalGas, totalTip + quoted.subsidy)))
  ) {
    totalTip -= opts.tipOf(batch[batch.length - 1]);
    batch = batch.slice(0, -1);
    quoted = await quote(batch);
  }

  // An empty batch has nothing to submit, so report a zero quote regardless of what the quote fn returns for it.
  return { batch, quote: batch.length === 0 ? { totalGas: 0n, subsidy: 0n } : quoted };
}
