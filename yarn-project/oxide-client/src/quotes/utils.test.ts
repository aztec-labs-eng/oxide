import { describe, expect, it } from '@jest/globals';

import { stepMinOut } from './utils.js';

describe('stepMinOut', () => {
  const quote = { expectedOut: 2_495_000_000n };

  it('takes the minOut of the caller', () => {
    expect(stepMinOut(quote, { minOut: 7n })).toBe(7n);
  });

  it('takes the basis points off the expected output, rounded down', () => {
    expect(stepMinOut(quote, { maxSlippageBps: 30 })).toBe(2_487_515_000n);
    expect(stepMinOut({ expectedOut: 999n }, { maxSlippageBps: 30 })).toBe(996n);
  });

  it('rejects a slippage that is not an integer from 0 to 9999', () => {
    for (const bps of [-1, 1.5, 10_000]) {
      expect(() => stepMinOut(quote, { maxSlippageBps: bps })).toThrow(/maxSlippageBps/);
    }
  });
});
