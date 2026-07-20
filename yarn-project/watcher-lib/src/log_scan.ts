/**
 * Calls `scan` over `[fromBlock, toBlock]` in `window`-sized chunks, in ascending order. RPC providers cap the block
 * range and/or response size of a single `eth_getLogs` call, so an unwindowed scan over a wide range risks hitting
 * those limits; the caller picks `window` to stay under them.
 */
export async function scanLogsInWindows(
  range: {
    fromBlock: bigint;
    toBlock: bigint;
    /** Max blocks per `eth_getLogs` call. */
    window: bigint;
  },
  scan: (fromBlock: bigint, toBlock: bigint) => Promise<void> | void,
): Promise<void> {
  const { fromBlock, toBlock, window } = range;
  for (let lo = fromBlock; lo <= toBlock; lo += window) {
    const hi = lo + window - 1n > toBlock ? toBlock : lo + window - 1n;
    await scan(lo, hi);
  }
}
