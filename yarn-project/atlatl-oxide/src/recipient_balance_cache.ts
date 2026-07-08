import type { Hex } from 'viem';

/**
 * A recipient token-balance reader with a per-recipient cache. Shared by the portal gas model (real-tx
 * cold-write premium) and the subsidy model (subsidy-amount mirror) so each recipient is fetched at most
 * once. Balances don't move during a profitability pass (no tx executes), so the cache is exact within a
 * pass; `reset()` drops it at the pass boundary so the next pass reads fresh chain state.
 */
export interface RecipientBalanceCache {
  balanceOf(recipient: Hex): Promise<bigint>;
  reset(): void;
}

/** Build a {@link RecipientBalanceCache} over a raw balance read. Caches the promise, so concurrent reads of
 *  the same recipient coalesce. */
export function makeRecipientBalanceCache(read: (recipient: Hex) => Promise<bigint>): RecipientBalanceCache {
  const cache = new Map<Hex, Promise<bigint>>();
  return {
    balanceOf(recipient: Hex): Promise<bigint> {
      let pending = cache.get(recipient);
      if (!pending) {
        pending = read(recipient);
        cache.set(recipient, pending);
      }
      return pending;
    },
    reset(): void {
      cache.clear();
    },
  };
}
