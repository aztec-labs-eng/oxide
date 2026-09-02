import { describe, expect, it } from '@jest/globals';

import { assertCallerAccount } from './guards.js';

describe('assertCallerAccount', () => {
  it('accepts the account the deployment env profile names', () => {
    expect(assertCallerAccount('prod', '432342420910')).toBe('432342420910');
    expect(assertCallerAccount('staging', '469938015483')).toBe('469938015483');
    expect(assertCallerAccount('dev', '694559095512')).toBe('694559095512');
  });

  it('refuses another account and names both', () => {
    expect(() => assertCallerAccount('prod', '478111025638')).toThrow(
      /credentials are for 478111025638, but deployment env 'prod' is account 432342420910/,
    );
  });

  it('refuses a missing account id', () => {
    expect(() => assertCallerAccount('dev', undefined)).toThrow(/no account id/);
  });
});
