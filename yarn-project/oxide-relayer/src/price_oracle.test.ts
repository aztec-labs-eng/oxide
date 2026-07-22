import { describe, expect, it } from '@jest/globals';

import { assertProfitGateSupported } from './price_oracle.js';

// GK-821: profit-gated submission must fail closed while the only oracle is the identity placeholder.
describe('assertProfitGateSupported (GK-821)', () => {
  it('refuses profit-gated submission when no real price oracle is configured', () => {
    expect(() => assertProfitGateSupported(true, false, 'Deposit sweep')).toThrow(/identity placeholder/);
  });

  it('names the escape hatch (allow-unprofitable) in the error', () => {
    expect(() => assertProfitGateSupported(true, false, 'L1 operation')).toThrow(/ALLOW_UNPROFITABLE/i);
  });

  it('permits the explicit allow-unprofitable override', () => {
    expect(() => assertProfitGateSupported(true, true, 'Deposit sweep')).not.toThrow();
  });

  it('is a no-op when the submission mode is disabled', () => {
    expect(() => assertProfitGateSupported(false, false, 'Deposit sweep')).not.toThrow();
  });
});
