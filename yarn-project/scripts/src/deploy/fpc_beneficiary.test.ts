import type { FpcBeneficiaryBurn } from '@oxide/deploy-lib/state.js';

import { describe, expect, it } from '@jest/globals';

import {
  type ClaimFpcEligibility,
  assertFpcBeneficiaryFresh,
  deriveClaimFpcAddress,
  recordedFactoryOf,
} from './fpc_beneficiary.js';

const A = `0x${'11'.repeat(32)}`;
const B = `0x${'22'.repeat(32)}`;
const REG = '0xreg1';
const OWNER = '0xowner1';
const FACTORY = '0xfactory1';

const LIVE: ClaimFpcEligibility = { nameRegistry: REG, domainOwner: OWNER, accountFactory: FACTORY };

function burn(over: Partial<FpcBeneficiaryBurn> = {}): FpcBeneficiaryBurn {
  return {
    beneficiary: A,
    portal: '0xportal',
    fpcFunder: '0xfunder',
    version: 'v3',
    nameRegistry: REG,
    domainOwner: OWNER,
    accountFactory: FACTORY,
    ...over,
  };
}

function check(beneficiary: string, burns: FpcBeneficiaryBurn[], eligibility = LIVE): void {
  assertFpcBeneficiaryFresh(beneficiary, burns, { deploymentEnv: 'dev', eligibility });
}

/** The wallet team's published ClaimFPC counterfactuals (`CLAIM_FPC_ADDRESS_PINS`), which their deploy derives
 *  from the real artifact via `getContractInstanceFromInstantiationParams`. The class id is the `claim_fpc`
 *  contract class all three were minted against; a toolchain bump moves it and every address below. */
const CLASS_ID = '0x302eef07488415309a38be86695bc85293867d69deff4182c8dc9e49da8f5a69';
const SALT_V3 = '0x0000000000000000000000000000000000000000636c61696d5f6670635f7633';
const SALT_V4 = '0x0000000000000000000000000000000000000000636c61696d5f6670635f7634';

const PUBLISHED_PINS = [
  {
    network: 'sandbox',
    salt: SALT_V3,
    passwordHash: '0x228c6e38025dec30f8a4bf6971f00e3b50ba6a604cca1dfcdeb8cb18ae2e4701',
    address: '0x0c358c0bb95f3a421f2dd1ce172690810cb66a93eebcf8384850e09d18c74127',
  },
  {
    network: 'testnet',
    salt: SALT_V4,
    passwordHash: '0x1114f3631e1b6c488135cdb276c329a31736cd74a1755352346fddcc5185253c',
    address: '0x1c8226711be1a947f4d1cc3261a5d42087d082852df74652ab18aba6daaf1644',
  },
  {
    network: 'mainnet',
    salt: SALT_V3,
    passwordHash: '0x1114f3631e1b6c488135cdb276c329a31736cd74a1755352346fddcc5185253c',
    address: '0x1dfffeaa2377670665e5b02440533658fbf9b45b1579a4aef97317404e0027fd',
  },
];

const inputs = { classId: '0x1111', passwordHash: '0x2222', salt: '0x05' };

describe('deriveClaimFpcAddress', () => {
  it('is deterministic and moves with the salt', async () => {
    const a = await deriveClaimFpcAddress(inputs);
    expect(a).toBe(await deriveClaimFpcAddress(inputs));
    expect(a).toMatch(/^0x[0-9a-f]{64}$/);
    expect(a).not.toBe(await deriveClaimFpcAddress({ ...inputs, salt: '0x06' }));
  });

  it('moves with the class id and the password hash', async () => {
    const a = await deriveClaimFpcAddress(inputs);
    expect(a).not.toBe(await deriveClaimFpcAddress({ ...inputs, classId: '0x1112' }));
    expect(a).not.toBe(await deriveClaimFpcAddress({ ...inputs, passwordHash: '0x2223' }));
  });

  // Our hand-built constructor ABI must agree with their artifact-driven derivation, or the funder deposits
  // to an address they will never deploy at. Immutable both sides, so this is the only place to catch it.
  it.each(PUBLISHED_PINS)('reproduces the published $network counterfactual', async pin => {
    expect(await deriveClaimFpcAddress({ classId: CLASS_ID, passwordHash: pin.passwordHash, salt: pin.salt })).toBe(
      pin.address,
    );
  });
});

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
    expect(() => check(A, [burn()], { nameRegistry: '0xreg2', domainOwner: OWNER, accountFactory: FACTORY })).toThrow(
      /nameRegistry 0xreg1 -> 0xreg2/,
    );
  });

  it('refuses when the domain owner rotated under an unchanged registry', () => {
    expect(() => check(A, [burn()], { nameRegistry: REG, domainOwner: '0xowner2', accountFactory: FACTORY })).toThrow(
      /domainOwner 0xowner1 -> 0xowner2/,
    );
  });

  it('names both when both moved', () => {
    expect(() =>
      check(A, [burn()], { nameRegistry: '0xreg2', domainOwner: '0xowner2', accountFactory: FACTORY }),
    ).toThrow(/nameRegistry .*, domainOwner /);
  });

  it('fails closed on a record predating the eligibility fields', () => {
    expect(() =>
      check(A, [burn({ nameRegistry: undefined, domainOwner: undefined, accountFactory: undefined })]),
    ).toThrow(/carry no accountFactory/);
  });

  it('refuses when the account factory rolled under an unchanged registry', () => {
    expect(() => check(A, [burn()], { nameRegistry: REG, domainOwner: OWNER, accountFactory: '0xfactory2' })).toThrow(
      /baked against accountFactory 0xfactory1.*now records 0xfactory2/s,
    );
  });

  it('fails closed on a record that predates the account factory field', () => {
    expect(() => check(A, [burn({ accountFactory: undefined })])).toThrow(/carry no accountFactory/);
  });

  // The publish refuses a record that proves no single factory, so this gate refuses it too. Passing here would
  // let 01-l1 broadcast and record a version that 05-manifest then refuses to publish.
  it('refuses a record that mixes a bake naming the live factory with one that predates the field', () => {
    expect(() => check(A, [burn({ portal: '0xp1' }), burn({ portal: '0xp2', accountFactory: undefined })])).toThrow(
      /carry no accountFactory/,
    );
  });

  it('refuses a record whose bakes name different factories', () => {
    expect(() => check(A, [burn({ portal: '0xp1' }), burn({ portal: '0xp2', accountFactory: '0xfactory2' })])).toThrow(
      /conflicting evidence/,
    );
  });

  it('refuses when every bake names the previous factory', () => {
    expect(() =>
      check(A, [burn({ portal: '0xp1' }), burn({ portal: '0xp2' })], { ...LIVE, accountFactory: '0xfactory2' }),
    ).toThrow(/baked against accountFactory 0xfactory1.*now records 0xfactory2/s);
  });

  it('passes a reuse under the same factory', () => {
    expect(() => check(A, [burn({ portal: '0xold', version: 'v2' })])).not.toThrow();
  });

  it('passes when any earlier bake matches the live constants', () => {
    const stale = burn({ portal: '0xp1', nameRegistry: '0xreg0', domainOwner: '0xowner0' });
    expect(() => check(A, [stale, burn({ portal: '0xp2' })])).not.toThrow();
  });

  it('matches the beneficiary case-insensitively', () => {
    const upper = A.toUpperCase().replace('0X', '0x');
    expect(() =>
      check(upper, [burn()], { nameRegistry: '0xreg2', domainOwner: OWNER, accountFactory: FACTORY }),
    ).toThrow(/was baked into portal/);
  });

  it('points at re-seeding the salt, and offers no override', () => {
    expect(() => check(A, [burn()], { nameRegistry: '0xreg2', domainOwner: OWNER, accountFactory: FACTORY })).toThrow(
      /seed --claim-fpc-salt 0x… --force/,
    );
  });
});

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

describe('recordedFactoryOf', () => {
  const FPC = `0x${'aa'.repeat(32)}`;
  const OTHER_FPC = `0x${'bb'.repeat(32)}`;
  const F1 = '0x1111111111111111111111111111111111111111';
  const F2 = '0x2222222222222222222222222222222222222222';
  const rec = (over: Record<string, unknown> = {}) => ({
    portal: '0x3333333333333333333333333333333333333333',
    beneficiary: FPC,
    fpcFunder: '0x4444444444444444444444444444444444444444',
    version: 'v3',
    accountFactory: F1,
    ...over,
  });

  it('takes the factory the burns of that beneficiary agree on', () => {
    expect(recordedFactoryOf([rec({ beneficiary: OTHER_FPC, accountFactory: F2 }), rec()], FPC)).toBe(F1);
  });

  it('refuses a beneficiary with no recorded burn', () => {
    expect(() => recordedFactoryOf([rec({ beneficiary: OTHER_FPC })], FPC)).toThrow(/no recorded FPC burn/);
  });

  // A burn recorded before the field existed says nothing, and the factory recorded now is not evidence of it.
  it('refuses a record that mixes a known and an unknown factory, and names both exits', () => {
    expect(() => recordedFactoryOf([rec(), rec({ accountFactory: undefined, version: 'v4' })], FPC)).toThrow(
      /deploy:backfill-fpc-factory.*seed a new ClaimFPC salt/s,
    );
  });

  it('refuses burns of one beneficiary that name different factories', () => {
    expect(() => recordedFactoryOf([rec(), rec({ accountFactory: F2, version: 'v4' })], FPC)).toThrow(
      /conflicting evidence/,
    );
  });
});
