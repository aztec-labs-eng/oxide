import { describe, expect, it } from '@jest/globals';

import { planDomainOwnerHandover } from './domain_owner_handover.js';

const KMS = '0x768001056e4d89fd45bf74df3d91809f9beb1ee1';
const HOT = '0x078987244486FF338f74db48530AFBd3abA60fD5';
const OTHER = '0x3DC6Baf4D00Cc6C515a34612d4CAc6e1fe30d07E';

describe('planDomainOwnerHandover', () => {
  it('is a no-op when the configured owner is already on chain, whatever the case', () => {
    expect(
      planDomainOwnerHandover({
        configured: KMS.toUpperCase().replace('0X', '0x'),
        current: KMS,
        hotOwnerAddress: HOT,
        configuredHasCode: false,
      }),
    ).toBe('noop');
  });

  it('updates when the on-chain owner is the hot signing key', () => {
    expect(
      planDomainOwnerHandover({ configured: KMS, current: HOT, hotOwnerAddress: HOT, configuredHasCode: false }),
    ).toBe('update');
  });

  it('refuses to move an owner that is neither the hot key nor the configured one, naming all three', () => {
    expect(() =>
      planDomainOwnerHandover({ configured: KMS, current: OTHER, hotOwnerAddress: HOT, configuredHasCode: false }),
    ).toThrow(new RegExp(`${OTHER}.*${HOT}.*${KMS}`));
  });

  it('refuses a contract address even when it is already the owner', () => {
    expect(() =>
      planDomainOwnerHandover({ configured: KMS, current: KMS, hotOwnerAddress: HOT, configuredHasCode: true }),
    ).toThrow(/has code/);
  });

  it('refuses the zero address', () => {
    expect(() =>
      planDomainOwnerHandover({
        configured: `0x${'0'.repeat(40)}`,
        current: HOT,
        hotOwnerAddress: HOT,
        configuredHasCode: false,
      }),
    ).toThrow(/zero address/);
  });

  it('refuses a malformed address', () => {
    expect(() =>
      planDomainOwnerHandover({ configured: '0xnope', current: HOT, hotOwnerAddress: HOT, configuredHasCode: false }),
    ).toThrow(/not a 20-byte/);
  });
});
