import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';

/** Polls `eth_blockNumber` on `client` (bypassing viem's per-client cache) until it reports a head ≥ `target`,
 *  giving the caller a read-after-write guarantee at the cost of at most one block of latency.
 *
 *  A load-balanced RPC can return a receipt from a replica at block N while the next `eth_call` on the same
 *  client hits a replica still serving block N-1, so state written by the tx reads as stale and the following
 *  contract call reverts at pre-flight simulation.
 */
export async function waitForRpcHead(
  client: Pick<ExtendedViemWalletClient, 'getBlockNumber'>,
  target: bigint,
  {
    timeoutMs = 30_000,
    initialDelayMs = 250,
    maxDelayMs = 2_000,
    now = Date.now,
    sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  }: {
    timeoutMs?: number;
    initialDelayMs?: number;
    maxDelayMs?: number;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<void> {
  const deadlineMs = now() + timeoutMs;
  let delayMs = initialDelayMs;
  while (true) {
    const head = await client.getBlockNumber({ cacheTime: 0 });
    if (head >= target) {
      return;
    }
    if (now() >= deadlineMs) {
      throw new Error(
        `waitForRpcHead: RPC head ${head} still behind receipt block ${target} after ${timeoutMs}ms — ` +
          `load-balanced replica lag? (consider a single-node RPC for read-after-write flows)`,
      );
    }
    await sleep(delayMs);
    delayMs = Math.min(delayMs * 2, maxDelayMs);
  }
}
