import { describe, expect, it } from '@jest/globals';
import type { Address } from 'viem';

import { resolveRegistrationBeneficiary } from './deployment_env_l1.js';

const DOMAIN_OWNER = '0x1111111111111111111111111111111111111111' as Address;
const FUNDER = '0x2222222222222222222222222222222222222222';

describe('resolveRegistrationBeneficiary', () => {
  it('takes the flag, checksummed', () => {
    const args = ['--registration-beneficiary', FUNDER];
    expect(resolveRegistrationBeneficiary(args, DOMAIN_OWNER, 0n, 0n)).toBe(FUNDER);
  });

  it('falls back to the domain owner only when neither amount is set', () => {
    expect(resolveRegistrationBeneficiary([], DOMAIN_OWNER, 0n, 0n)).toBe(DOMAIN_OWNER);
  });

  // The defect this guards: without the flag, id 0 is the hot NameClaim signing key, and the wallet commits id 0.
  it('demands the funder once a fee is configured', () => {
    expect(() => resolveRegistrationBeneficiary([], DOMAIN_OWNER, 0n, 5n)).toThrow(/--registration-beneficiary/);
  });

  it('demands the funder once a floor is configured', () => {
    expect(() => resolveRegistrationBeneficiary([], DOMAIN_OWNER, 5n, 0n)).toThrow(/--registration-beneficiary/);
  });

  it('still accepts an explicit funder alongside a fee', () => {
    const args = ['--registration-beneficiary', FUNDER];
    expect(resolveRegistrationBeneficiary(args, DOMAIN_OWNER, 5n, 5n)).toBe(FUNDER);
  });

  it('rejects a malformed address', () => {
    const args = ['--registration-beneficiary', '0xnope'];
    expect(() => resolveRegistrationBeneficiary(args, DOMAIN_OWNER, 0n, 0n)).toThrow(/not a valid address/);
  });

  it('rejects the zero address', () => {
    const args = ['--registration-beneficiary', '0x0000000000000000000000000000000000000000'];
    expect(() => resolveRegistrationBeneficiary(args, DOMAIN_OWNER, 0n, 0n)).toThrow(/zero address/);
  });
});
