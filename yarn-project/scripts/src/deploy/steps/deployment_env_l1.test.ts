import { describe, expect, it } from '@jest/globals';
import type { Address } from 'viem';

import { assertContractsRedeployConfirmation, resolveRegistrationBeneficiary } from './deployment_env_l1.js';

const DOMAIN_OWNER = '0x1111111111111111111111111111111111111111' as Address;
const FUNDER = '0x2222222222222222222222222222222222222222';

describe('assertContractsRedeployConfirmation', () => {
  it('is false when the flag is absent', () => {
    expect(assertContractsRedeployConfirmation([], 'prod')).toBe(false);
  });

  it('is true when the flag names the target env', () => {
    expect(assertContractsRedeployConfirmation(['--confirm-contracts', 'prod'], 'prod')).toBe(true);
  });

  it('throws when the flag names another env', () => {
    expect(() => assertContractsRedeployConfirmation(['--confirm-contracts', 'staging'], 'prod')).toThrow(
      /'staging' does not name the target deployment env 'prod'/,
    );
  });
});

describe('resolveRegistrationBeneficiary', () => {
  it('takes the flag, checksummed', () => {
    const args = ['--registration-beneficiary', FUNDER];
    expect(resolveRegistrationBeneficiary(args, DOMAIN_OWNER, 0n, 0n)).toBe(FUNDER);
  });

  it('falls back to the domain owner only when neither amount is set', () => {
    expect(resolveRegistrationBeneficiary([], DOMAIN_OWNER, 0n, 0n)).toBe(DOMAIN_OWNER);
  });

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
