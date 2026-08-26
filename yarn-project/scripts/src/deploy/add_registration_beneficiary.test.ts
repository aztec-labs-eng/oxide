import { describe, expect, it } from '@jest/globals';

import { takeDomainOwnerPrivateKey } from './add_registration_beneficiary.js';

describe('registration beneficiary signer input', () => {
  it('reads and immediately clears the private key environment input', () => {
    const env = { OXIDE_DOMAIN_OWNER_PRIVATE_KEY: `0x${'11'.repeat(32)}` };
    expect(takeDomainOwnerPrivateKey(env)).toBe(`0x${'11'.repeat(32)}`);
    expect(env.OXIDE_DOMAIN_OWNER_PRIVATE_KEY).toBeUndefined();
  });

  it('rejects malformed private keys after clearing them', () => {
    const env = { OXIDE_DOMAIN_OWNER_PRIVATE_KEY: '0xdead' };
    expect(() => takeDomainOwnerPrivateKey(env)).toThrow(/32-byte/);
    expect(env.OXIDE_DOMAIN_OWNER_PRIVATE_KEY).toBeUndefined();
  });
});
