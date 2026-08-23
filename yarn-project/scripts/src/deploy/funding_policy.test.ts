import { describe, expect, it } from '@jest/globals';
import { parseEther } from 'viem';

import { fundingPolicyFor } from './funding_policy.js';

describe('fundingPolicyFor', () => {
  it('keeps automated funding testnet-only', () => {
    expect(fundingPolicyFor('dev').automated).toBe(true);
    expect(fundingPolicyFor('staging').automated).toBe(true);
    expect(fundingPolicyFor('prod').automated).toBe(false);
  });

  it('gives every role refill headroom and aligns the registrar trigger with its 1 ETH alarm', () => {
    const policy = fundingPolicyFor('staging');
    for (const role of Object.values(policy.eth)) {
      expect(parseEther(role.targetEth)).toBeGreaterThan(parseEther(role.minimumEth));
    }
    expect(policy.eth['tee-registrar'].minimumEth).toBe('1');
  });
});
