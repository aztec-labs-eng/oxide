/** Candidates in the order selection considers them: highest tip first. */
export function sortByTipDescending<T>(candidates: readonly T[], tipOf: (candidate: T) => bigint): T[] {
  return [...candidates].sort((a, b) => {
    const ta = tipOf(a);
    const tb = tipOf(b);
    return tb > ta ? 1 : tb < ta ? -1 : 0;
  });
}

/**
 * Assemble the largest batch that fits the caps: fill to the item cap (highest tip first), then drop the
 * lowest-tip candidate one at a time until the batch fits the tx gas cap. Payment is asserted on-chain (Pool
 * reward floors, executor payout assertion), so selection bounds only size and gas. Shared by the withdrawal
 * batcher and the prover-claim batcher.
 *
 * Returns the batch alongside its final quote, so callers get the authoritative gas of the selected set
 * without re-quoting it.
 */
export async function selectBatch<T, Q extends { totalGas: bigint }>(
  candidates: readonly T[],
  quote: (batch: readonly T[]) => Promise<Q>,
  opts: {
    tipOf: (candidate: T) => bigint;
    // Absent means no item cap — only the gas cap bounds the batch.
    maxItemsPerBatch?: number;
    maxBatchGas: bigint;
  },
): Promise<{ batch: T[]; quote: Q | undefined }> {
  const sorted = sortByTipDescending(candidates, opts.tipOf);

  let batch = sorted.slice(0, Math.max(0, opts.maxItemsPerBatch ?? sorted.length));
  let quoted = await quote(batch);

  // Trim the lowest-tip tail while the batch overshoots the gas cap.
  while (batch.length > 0 && quoted.totalGas > opts.maxBatchGas) {
    batch = batch.slice(0, -1);
    quoted = await quote(batch);
  }

  // An empty batch has nothing to submit, so report no quote regardless of what the quote fn returns for it.
  return { batch, quote: batch.length === 0 ? undefined : quoted };
}
