import { describe, expect, it } from '@jest/globals';

import { computeSafeGasPriceWei } from './subsidy_model.js';

describe('computeSafeGasPriceWei', () => {
  it('raises the price to the model ceiling when it exceeds the network estimate', () => {
    const result = computeSafeGasPriceWei({ networkGasPriceWei: 10n, maxGasPriceWei: 50n });
    expect(result).toBe(50n);
  });

  it('never drops below the network estimate when the ceiling is lower', () => {
    const result = computeSafeGasPriceWei({ networkGasPriceWei: 60n, maxGasPriceWei: 50n });
    expect(result).toBe(60n);
  });

  it('falls back to the network estimate when no ceiling is known', () => {
    const result = computeSafeGasPriceWei({ networkGasPriceWei: 10n });
    expect(result).toBe(10n);
  });

  it('uses the network estimate when it exactly matches the ceiling', () => {
    const result = computeSafeGasPriceWei({ networkGasPriceWei: 10n, maxGasPriceWei: 10n });
    expect(result).toBe(10n);
  });
});
