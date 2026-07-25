const SECONDS_PER_HOUR = 3600;

type Allowance = { remaining: number; lastSeenMs: number };

/**
 * Caps how many resolves a `(clientIp, nameHash)` pair gets per hour. A pair may spend the whole hour's allowance in
 * one burst and then waits for it to trickle back. State is in memory, so a restart hands every pair a full allowance.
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

    const elapsedSec = Math.max(0, now - allowance.lastSeenMs) / 1000;
    const accrued = (elapsedSec * this.requestsPerHour) / SECONDS_PER_HOUR;
    const remaining = Math.min(this.requestsPerHour, allowance.remaining + accrued);

    if (remaining < 1) {
      this.allowances.set(key, { remaining, lastSeenMs: now });
      return false;
    }
    this.allowances.set(key, { remaining: remaining - 1, lastSeenMs: now });
    return true;
  }
}
