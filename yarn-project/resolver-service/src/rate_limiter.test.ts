import { beforeEach, describe, expect, it } from '@jest/globals';

import { RateLimiter } from './rate_limiter.js';

describe('RateLimiter', () => {
  let now: number;

  beforeEach(() => {
    now = 1_000_000;
  });

  // 3/hour → starts with 3, accrues 1 more every 1200 s.
  const limiter = () => new RateLimiter(3, () => now);

  it('allows up to the hourly allowance then rejects', () => {
    const rl = limiter();
    expect(rl.allow('1.2.3.4', 'name')).toBe(true);
    expect(rl.allow('1.2.3.4', 'name')).toBe(true);
    expect(rl.allow('1.2.3.4', 'name')).toBe(true);
    expect(rl.allow('1.2.3.4', 'name')).toBe(false);
  });

  it('replenishes over time', () => {
    const rl = limiter();
    for (let i = 0; i < 3; i++) {
      rl.allow('ip', 'name');
    }
    expect(rl.allow('ip', 'name')).toBe(false);
    now += 2 * 1200 * 1000; // 2 requests accrued back
    expect(rl.allow('ip', 'name')).toBe(true);
    expect(rl.allow('ip', 'name')).toBe(true);
    expect(rl.allow('ip', 'name')).toBe(false);
  });

  it('allowances are per (IP, name)', () => {
    const rl = limiter();
    for (let i = 0; i < 3; i++) {
      rl.allow('ip', 'a');
    }
    expect(rl.allow('ip', 'a')).toBe(false);
    expect(rl.allow('ip', 'b')).toBe(true);
    expect(rl.allow('other-ip', 'a')).toBe(true);
  });
});
