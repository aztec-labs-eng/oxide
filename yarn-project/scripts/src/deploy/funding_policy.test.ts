import { describe, expect, it } from '@jest/globals';
import { parseEther } from 'viem';

import { fundingPolicyFor } from './funding_policy.js';

describe('fundingPolicyFor', () => {
  it('keeps automated funding testnet-only', () => {
    expect(fundingPolicyFor('dev').automated).toBe(true);
    expect(fundingPolicyFor('staging').automated).toBe(true);
    expect(fundingPolicyFor('prod').automated).toBe(false);
  });

  it('gives every role refill headroom and aligns the registrar trigger with its low-balance alarm', () => {
    const policy = fundingPolicyFor('staging');
    for (const role of Object.values(policy.eth)) {
      expect(parseEther(role.targetEth)).toBeGreaterThan(parseEther(role.minimumEth));
    }
    // world post's registrar_eth_low_threshold default carries the same value.
    expect(policy.eth['tee-registrar'].minimumEth).toBe('0.05');
  });
});
