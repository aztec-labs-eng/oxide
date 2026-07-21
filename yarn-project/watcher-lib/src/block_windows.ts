/**
 * Yields `[fromBlock, toBlock]` windows covering `range` in `window`-sized chunks, ascending. RPC providers cap the
 * block range and/or response size of a single `eth_getLogs` call, so the caller picks `window` to stay under them.
 */
export function* l1BlockWindows(range: {
  fromBlock: bigint;
  toBlock: bigint;
  /** Max blocks per window. */
  window: bigint;
}): Generator<{ fromBlock: bigint; toBlock: bigint }> {
  const { fromBlock, toBlock, window } = range;
  for (let lo = fromBlock; lo <= toBlock; lo += window) {
    yield { fromBlock: lo, toBlock: lo + window - 1n > toBlock ? toBlock : lo + window - 1n };
  }
}
