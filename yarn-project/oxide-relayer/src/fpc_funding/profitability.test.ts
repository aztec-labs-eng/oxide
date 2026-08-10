import { describe, expect, it } from '@jest/globals';

import { evaluateProfit } from './profitability.js';

describe('evaluateProfit', () => {
  it('accepts when bounty covers gas plus min profit exactly', () => {
    expect(evaluateProfit(15n * 10n ** 17n, 10n ** 18n, 5n * 10n ** 17n)).toBe(true);
  });

  it('rejects when bounty is below gas plus min profit', () => {
    expect(evaluateProfit(14n * 10n ** 17n, 10n ** 18n, 5n * 10n ** 17n)).toBe(false);
  });

  it('accepts a zero-min-profit call that just covers gas', () => {
    expect(evaluateProfit(10n ** 18n, 10n ** 18n, 0n)).toBe(true);
  });

  it('rejects a zero bounty regardless of cheap gas', () => {
    expect(evaluateProfit(0n, 1n, 0n)).toBe(false);
  });
});
