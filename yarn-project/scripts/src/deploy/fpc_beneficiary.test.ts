import type { FpcBeneficiaryBurn } from '@oxide/deploy-lib/state.js';

import { describe, expect, it } from '@jest/globals';

import { deriveClaimFpcAddress, resolveFpcBeneficiary } from './fpc_beneficiary.js';

const inputs = { classId: '0x1111', passwordHash: '0x2222', salt: '0x05' };
const live = { accountRegistry: '0xaaaa', domainOwner: '0xbbbb' };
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

describe('resolveFpcBeneficiary', () => {
  it('uses the seeded salt on a first bake', async () => {
    const r = await resolveFpcBeneficiary(inputs, [], live);
    expect(r).toEqual({
      beneficiary: await deriveClaimFpcAddress(inputs),
      salt: `0x${'0'.repeat(63)}5`,
      bumped: false,
    });
  });

  it('reuses the address when prior bakes saw the same constants (portal-only redeploy)', async () => {
    const a = await deriveClaimFpcAddress(inputs);
    const r = await resolveFpcBeneficiary(inputs, [burn(a)], live);
    expect(r).toMatchObject({ beneficiary: a, bumped: false });
  });

  it('bumps the salt past every address baked against retired constants', async () => {
    const a5 = await deriveClaimFpcAddress(inputs);
    const a6 = await deriveClaimFpcAddress({ ...inputs, salt: '0x06' });
    const old = { accountRegistry: '0x0ld', domainOwner: live.domainOwner };
    const r = await resolveFpcBeneficiary(inputs, [burn(a5, old), burn(a6.toUpperCase(), old)], live);
    expect(r.bumped).toBe(true);
    expect(r.beneficiary).toBe(await deriveClaimFpcAddress({ ...inputs, salt: r.salt }));
    expect([a5, a6]).not.toContain(r.beneficiary);
  });

  it('treats a domain-owner rotation as retired', async () => {
    const a = await deriveClaimFpcAddress(inputs);
    const r = await resolveFpcBeneficiary(inputs, [burn(a, { ...live, domainOwner: '0xr0t' })], live);
    expect(r.bumped).toBe(true);
  });
});
