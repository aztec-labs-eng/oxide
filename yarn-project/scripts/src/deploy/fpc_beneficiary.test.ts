import type { FpcBeneficiaryBurn } from '@oxide/deploy-lib/state.js';

import { describe, expect, it } from '@jest/globals';

import { assertFpcBeneficiaryFresh, deriveClaimFpcAddress } from './fpc_beneficiary.js';

const inputs = { classId: '0x1111', passwordHash: '0x2222', salt: '0x05' };
const live = { accountRegistry: '0xaaaa', domainOwner: '0xbbbb' };
const ctx = { deploymentEnv: 'dev', eligibility: live };
const burn = (beneficiary: string, eligibility = live): FpcBeneficiaryBurn => ({
  beneficiary,
  portal: '0xp',
  fpcFunder: '0xf',
  version: 'v1',
  ...eligibility,
});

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

describe('deriveClaimFpcAddress', () => {
  it('is deterministic and moves with the salt', async () => {
    const a = await deriveClaimFpcAddress(inputs);
    expect(a).toBe(await deriveClaimFpcAddress(inputs));
    expect(a).toMatch(/^0x[0-9a-f]{64}$/);
    expect(a).not.toBe(await deriveClaimFpcAddress({ ...inputs, salt: '0x06' }));
  });

  // Our hand-built constructor ABI must agree with their artifact-driven derivation, or the funder deposits
  // to an address they will never deploy at. Immutable both sides, so this is the only place to catch it.
  it.each(PUBLISHED_PINS)('reproduces the published $network counterfactual', async pin => {
    expect(await deriveClaimFpcAddress({ classId: CLASS_ID, passwordHash: pin.passwordHash, salt: pin.salt })).toBe(
      pin.address,
    );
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
  });
});
