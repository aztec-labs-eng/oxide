import type { FpcBeneficiaryBurn } from '@oxide/deploy-lib/state.js';

import { describe, expect, it } from '@jest/globals';

import { assertFpcBeneficiaryFresh, deriveClaimFpcAddress } from './fpc_beneficiary.js';

const inputs = { classId: '0x1111', passwordHash: '0x2222', salt: '0x05' };
const live = { accountRegistry: '0xaaaa', domainOwner: '0xbbbb' };
const ctx = { deploymentEnv: 'dev', eligibility: live, acknowledged: false };
const burn = (beneficiary: string, eligibility = live): FpcBeneficiaryBurn => ({
  beneficiary,
  portal: '0xp',
  fpcFunder: '0xf',
  version: 'v1',
  ...eligibility,
});

describe('deriveClaimFpcAddress', () => {
  it('is deterministic and moves with the salt', async () => {
    const a = await deriveClaimFpcAddress(inputs);
    expect(a).toBe(await deriveClaimFpcAddress(inputs));
    expect(a).toMatch(/^0x[0-9a-f]{64}$/);
    expect(a).not.toBe(await deriveClaimFpcAddress({ ...inputs, salt: '0x06' }));
  });
});

describe('assertFpcBeneficiaryFresh on a derived address', () => {
  it('passes a first bake and a same-constants reuse', async () => {
    const a = await deriveClaimFpcAddress(inputs);
    expect(() => assertFpcBeneficiaryFresh(a, [], ctx)).not.toThrow();
    expect(() => assertFpcBeneficiaryFresh(a, [burn(a.toUpperCase())], ctx)).not.toThrow();
  });

  it('refuses an address baked against a retired registry and points at re-seeding the salt', async () => {
    const a = await deriveClaimFpcAddress(inputs);
    const old = { accountRegistry: '0x0ld', domainOwner: live.domainOwner };
    expect(() => assertFpcBeneficiaryFresh(a, [burn(a, old)], ctx)).toThrow(/--claim-fpc-salt/);
    expect(() => assertFpcBeneficiaryFresh(a, [burn(a, old)], { ...ctx, acknowledged: true })).not.toThrow();
  });
});
