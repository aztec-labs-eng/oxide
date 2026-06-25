const SECONDS_PER_HOUR = 3600;

/** How many requests a key has left, and when its allowance was last updated. */
type Allowance = { remaining: number; lastSeenMs: number };

/**
 * Caps how many requests can be made per hour for a given `[sender_ip_address, ens_domain]` pair.
 *
 * Each pair starts with a full hour's allowance; every allowed request spends one, and the allowance replenishes
 * continuously up to `requestsPerHour`. A pair can spend the whole hour's worth in one burst and then waits for it to
 * trickle back. The allowance is fractional, so a pair is rejected until at least one whole request has accrued. State
 * is in memory, so a restart restores every pair to a full allowance.
 *
 * TODO(GK-740): Extract a `RateLimiter` interface and rename this to `InMemoryRateLimiter`; back it with Redis so the
 * allowance is shared across instances. See https://linear.app/aztec-labs/issue/GK-740
 */
export class RateLimiter {
  private readonly allowances = new Map<string, Allowance>();
  private readonly requestsPerHour: number;

  constructor(
    requestsPerHour: number,
    private readonly now: () => number = () => Date.now(),
  ) {
    this.requestsPerHour = requestsPerHour;
  }

  /** Spends one request for the `(clientIp, nameHash)` pair. Returns false once the hour's allowance is used up. */
  allow(clientIp: string, nameHash: string): boolean {
    const key = `${clientIp}:${nameHash}`;
    const now = this.now();
    const allowance = this.allowances.get(key) ?? { remaining: this.requestsPerHour, lastSeenMs: now };

    // We add accrued to allowance first
    const elapsedSec = Math.max(0, now - allowance.lastSeenMs) / 1000;
    const accrued = (elapsedSec * this.requestsPerHour) / SECONDS_PER_HOUR;
    const remaining = Math.min(this.requestsPerHour, allowance.remaining + accrued);

    // Now we check if there is still some allowance remaining
    if (remaining < 1) {
      this.allowances.set(key, { remaining, lastSeenMs: now });
      return false;
    }
    this.allowances.set(key, { remaining: remaining - 1, lastSeenMs: now });
    return true;
  }
}
