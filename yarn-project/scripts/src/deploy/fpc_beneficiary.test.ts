import type { FpcBeneficiaryBurn } from '@oxide/deploy-lib/state.js';

import { describe, expect, it } from '@jest/globals';

import { deriveClaimFpcAddress } from './desired/claim_fpc.js';
import { type ClaimFpcEligibility, assertFpcBeneficiaryFresh } from './fpc_beneficiary.js';

const A = `0x${'11'.repeat(32)}`;
const B = `0x${'22'.repeat(32)}`;
const REG = '0xreg1';
const OWNER = '0xowner1';

const LIVE: ClaimFpcEligibility = { nameRegistry: REG, domainOwner: OWNER };

function burn(over: Partial<FpcBeneficiaryBurn> = {}): FpcBeneficiaryBurn {
  return {
    beneficiary: A,
    portal: '0xportal',
    fpcFunder: '0xfunder',
    version: 'v3',
    nameRegistry: REG,
    domainOwner: OWNER,
    ...over,
  };
}

function check(beneficiary: string, burns: FpcBeneficiaryBurn[], eligibility = LIVE): void {
  assertFpcBeneficiaryFresh(beneficiary, burns, { deploymentEnv: 'dev', eligibility });
}

describe('assertFpcBeneficiaryFresh', () => {
  it('passes on the first bringup of a deployment env', () => {
    expect(() => check(A, [])).not.toThrow();
  });

  it('passes a beneficiary no portal has baked in', () => {
    expect(() => check(B, [burn()])).not.toThrow();
  });

  it('allows reuse while the eligibility constants hold — a portal-only redeploy', () => {
    expect(() => check(A, [burn({ portal: '0xold' })])).not.toThrow();
  });

  it('refuses when the name registry moved', () => {
    expect(() => check(A, [burn()], { nameRegistry: '0xreg2', domainOwner: OWNER })).toThrow(
      /nameRegistry 0xreg1 -> 0xreg2/,
    );
  });

  it('refuses when the domain owner rotated under an unchanged registry', () => {
    expect(() => check(A, [burn()], { nameRegistry: REG, domainOwner: '0xowner2' })).toThrow(
      /domainOwner 0xowner1 -> 0xowner2/,
    );
  });

  it('names both when both moved', () => {
    expect(() => check(A, [burn()], { nameRegistry: '0xreg2', domainOwner: '0xowner2' })).toThrow(
      /nameRegistry .*, domainOwner /,
    );
  });

  it('fails closed on a record predating the eligibility fields', () => {
    expect(() => check(A, [burn({ nameRegistry: undefined, domainOwner: undefined })])).toThrow(/\(unrecorded\)/);
  });

  it('passes when any earlier bake matches the live constants', () => {
    const stale = burn({ portal: '0xp1', nameRegistry: '0xreg0', domainOwner: '0xowner0' });
    expect(() => check(A, [stale, burn({ portal: '0xp2' })])).not.toThrow();
  });

  it('matches the beneficiary case-insensitively', () => {
    const upper = A.toUpperCase().replace('0X', '0x');
    expect(() => check(upper, [burn()], { nameRegistry: '0xreg2', domainOwner: OWNER })).toThrow(
      /was baked into portal/,
    );
  });

  it('points at re-seeding the salt, and offers no override', () => {
    expect(() => check(A, [burn()], { nameRegistry: '0xreg2', domainOwner: OWNER })).toThrow(
      /seed --claim-fpc-salt 0x… --force/,
    );
  });
});

const inputs = { classId: '0x1111', passwordHash: '0x2222', salt: '0x05' };

describe('assertFpcBeneficiaryFresh on a derived address', () => {
  it('passes a first bake and a same-constants reuse', async () => {
    const a = await deriveClaimFpcAddress(inputs);
    expect(() => check(a, [])).not.toThrow();
    expect(() => check(a, [burn({ beneficiary: a.toUpperCase().replace('0X', '0x') })])).not.toThrow();
  });

  it('refuses an address baked against a retired registry', async () => {
    const a = await deriveClaimFpcAddress(inputs);
    expect(() => check(a, [burn({ beneficiary: a, nameRegistry: '0xreg0' })])).toThrow(/--claim-fpc-salt/);
  });
});
