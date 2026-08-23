import { Fr } from '@aztec/aztec.js/fields';

import type { ClaimFpcRecord } from '@oxide/deploy-lib/resolver_state.js';

import { describe, expect, it } from '@jest/globals';

import {
  type ClaimFpcBinding,
  type ClaimFpcInputs,
  bindingFingerprint,
  deriveBeneficiary,
  resolveClaimFpc,
  saltFor,
  validateClaimFpcInputs,
} from './claim_fpc.js';

/**
 * The live zkmoney testnet + mainnet ClaimFPC, cross-checked against their own
 * `getContractInstanceFromInstantiationParams` on aztec 5.2.0 and against `CLAIM_FPC_ADDRESS_PINS`. If
 * this stops matching, oxide and zkmoney have diverged on the address preimage and every derived
 * beneficiary is wrong.
 */
const PINNED = {
  classId: '0x302eef07488415309a38be86695bc85293867d69deff4182c8dc9e49da8f5a69',
  passwordHash: '0x1114f3631e1b6c488135cdb276c329a31736cd74a1755352346fddcc5185253c',
  saltV3: '0x636c61696d5f6670635f7633',
  addressV3: '0x1dfffeaa2377670665e5b02440533658fbf9b45b1579a4aef97317404e0027fd',
};

const BINDING: ClaimFpcBinding = {
  chainId: '11155111',
  accountRegistry: '0xfc8ab430f6b7672b7b7113e262a4cc09b7c69cd6',
  accountFactory: '0x1111111111111111111111111111111111111111',
  accountFactoryImplementation: '0x2222222222222222222222222222222222222222',
  domainOwner: '0xcFFD626BAd048A0ccf59A712B2F1A05F62b47A8E',
};

/** Today's shape: zkmoney owns the salt, so it arrives seeded alongside their two values. */
const SEEDED = { classId: PINNED.classId, passwordHash: PINNED.passwordHash, salt: PINNED.saltV3 };
/** The destination: no seeded salt, so `saltFor` mints one. */
const DERIVED = { classId: PINNED.classId, passwordHash: PINNED.passwordHash };

async function mintedRecord(inputs: ClaimFpcInputs = SEEDED, binding = BINDING): Promise<ClaimFpcRecord> {
  const decision = await resolveClaimFpc({ inputs, binding, rotate: false, env: 'dev' });
  return decision.record;
}

describe('deriveBeneficiary', () => {
  it('reproduces the pinned zkmoney counterfactual from a class id alone', async () => {
    expect(await deriveBeneficiary(PINNED.classId, PINNED.passwordHash, Fr.fromHexString(PINNED.saltV3))).toBe(
      PINNED.addressV3,
    );
  });

  it('moves with the salt', async () => {
    const v4 = Fr.fromHexString('0x636c61696d5f6670635f7634');
    expect(await deriveBeneficiary(PINNED.classId, PINNED.passwordHash, v4)).not.toBe(PINNED.addressV3);
  });

  it('moves with the class id', async () => {
    const other = `0x${'07'.repeat(32)}`;
    expect(await deriveBeneficiary(other, PINNED.passwordHash, Fr.fromHexString(PINNED.saltV3))).not.toBe(
      PINNED.addressV3,
    );
  });

  it('moves with the password hash', async () => {
    const other = `0x${'09'.repeat(32)}`;
    expect(await deriveBeneficiary(PINNED.classId, other, Fr.fromHexString(PINNED.saltV3))).not.toBe(
      PINNED.addressV3,
    );
  });
});

describe('bindingFingerprint', () => {
  it('ignores address casing, since seeded inputs and chain reads disagree on it', () => {
    const upper = { ...BINDING, accountRegistry: BINDING.accountRegistry.toUpperCase().replace('0X', '0x') };
    expect(bindingFingerprint(upper)).toBe(bindingFingerprint(BINDING));
  });

  it('moves when any bound constant moves', () => {
    const base = bindingFingerprint(BINDING);
    for (const field of [
      'chainId',
      'accountRegistry',
      'accountFactory',
      'accountFactoryImplementation',
      'domainOwner',
    ] as const) {
      const moved = { ...BINDING, [field]: field === 'chainId' ? '1' : `0x${'ab'.repeat(20)}` };
      expect(bindingFingerprint(moved)).not.toBe(base);
    }
  });
});

describe('saltFor', () => {
  it('is deterministic, so the salt is reproducible from the published record', () => {
    const fp = bindingFingerprint(BINDING);
    expect(saltFor(fp, 0).toString()).toBe(saltFor(fp, 0).toString());
  });

  it('moves with the epoch, so a deliberate rotation moves the address with no constant moving', () => {
    const fp = bindingFingerprint(BINDING);
    expect(saltFor(fp, 1).toString()).not.toBe(saltFor(fp, 0).toString());
  });
});

describe('validateClaimFpcInputs', () => {
  it('accepts a short salt, since a field element is not padded when it is seeded', () => {
    expect(() => validateClaimFpcInputs({ salt: PINNED.saltV3 })).not.toThrow();
  });

  it('rejects a salt wider than a field', () => {
    expect(() => validateClaimFpcInputs({ salt: `0x${'ff'.repeat(33)}` })).toThrow(/salt/);
  });
});

describe('resolveClaimFpc with a seeded salt', () => {
  it('mints zkmoney’s own address, which is the point of seeding the salt', async () => {
    const decision = await resolveClaimFpc({ inputs: SEEDED, binding: BINDING, rotate: false, env: 'staging' });
    expect(decision.action).toBe('mint');
    expect(decision.record.beneficiary).toBe(PINNED.addressV3);
    expect(decision.record.saltSource).toBe('seeded');
    expect(decision.record.epoch).toBe(0);
  });

  it('reuses untouched — a version roll moves none of the bound constants', async () => {
    const existing = await mintedRecord();
    const decision = await resolveClaimFpc({
      existing,
      inputs: SEEDED,
      binding: BINDING,
      rotate: false,
      env: 'staging',
    });
    expect(decision.action).toBe('reuse');
    expect(decision.record.beneficiary).toBe(existing.beneficiary);
  });

  it('tolerates a re-seeded salt that widened to 32 bytes', async () => {
    const existing = await mintedRecord();
    const padded = { ...SEEDED, salt: existing.salt };
    const decision = await resolveClaimFpc({ existing, inputs: padded, binding: BINDING, rotate: false, env: 'staging' });
    expect(decision.action).toBe('reuse');
  });

  it('names zkmoney as the next actor, because the salt is not ours to bump', async () => {
    const existing = await mintedRecord();
    await expect(
      resolveClaimFpc({
        existing,
        inputs: SEEDED,
        binding: { ...BINDING, accountRegistry: `0x${'cd'.repeat(20)}` },
        rotate: false,
        env: 'staging',
      }),
    ).rejects.toThrow(/they bump CLAIM_FPC_SALT/);
  });

  it('refuses a rotation that would land on the same address', async () => {
    const existing = await mintedRecord();
    await expect(
      resolveClaimFpc({ existing, inputs: SEEDED, binding: BINDING, rotate: true, env: 'staging' }),
    ).rejects.toThrow(/would re-derive the same beneficiary/);
  });

  it('rotates once the salt itself was re-seeded', async () => {
    const existing = await mintedRecord();
    const decision = await resolveClaimFpc({
      existing,
      inputs: { ...SEEDED, salt: '0x636c61696d5f6670635f7634' },
      binding: BINDING,
      rotate: true,
      env: 'staging',
    });
    expect(decision.action).toBe('rotate');
    expect(decision.record.beneficiary).not.toBe(existing.beneficiary);
    expect(decision.action === 'rotate' && decision.moved).toContain(
      `salt ${existing.salt} -> 0x636c61696d5f6670635f7634`,
    );
  });
});

describe('resolveClaimFpc with a derived salt', () => {
  it('mints from the fingerprint when no salt is seeded', async () => {
    const decision = await resolveClaimFpc({ inputs: DERIVED, binding: BINDING, rotate: false, env: 'dev' });
    expect(decision.action).toBe('mint');
    expect(decision.record.saltSource).toBe('derived');
    expect(decision.record.salt).toBe(saltFor(bindingFingerprint(BINDING), 0).toString());
    expect(decision.record.beneficiary).toBe(
      await deriveBeneficiary(PINNED.classId, PINNED.passwordHash, saltFor(bindingFingerprint(BINDING), 0)),
    );
  });

  it('demands the handover inputs on a first mint', async () => {
    await expect(resolveClaimFpc({ inputs: {}, binding: BINDING, rotate: false, env: 'dev' })).rejects.toThrow(
      /resolver\/claim-fpc-class-id and resolver\/claim-fpc-password-hash/,
    );
  });

  it.each([
    ['accountRegistry', /accountRegistry .* -> .*cdcd/],
    ['accountFactoryImplementation', /accountFactoryImplementation/],
    ['domainOwner', /domainOwner/],
  ] as const)('refuses when %s moved', async (field, message) => {
    const existing = await mintedRecord(DERIVED);
    await expect(
      resolveClaimFpc({
        existing,
        inputs: DERIVED,
        binding: { ...BINDING, [field]: `0x${'cd'.repeat(20)}` },
        rotate: false,
        env: 'dev',
      }),
    ).rejects.toThrow(message);
  });

  it('refuses when the class id moved, which the fingerprint does not cover', async () => {
    const existing = await mintedRecord(DERIVED);
    await expect(
      resolveClaimFpc({
        existing,
        inputs: { ...DERIVED, classId: `0x${'05'.repeat(32)}` },
        binding: BINDING,
        rotate: false,
        env: 'dev',
      }),
    ).rejects.toThrow(/classId/);
  });

  it('offers --rotate-claim-fpc, because the salt is ours', async () => {
    const existing = await mintedRecord(DERIVED);
    await expect(
      resolveClaimFpc({
        existing,
        inputs: DERIVED,
        binding: { ...BINDING, accountRegistry: `0x${'cd'.repeat(20)}` },
        rotate: false,
        env: 'dev',
      }),
    ).rejects.toThrow(/--rotate-claim-fpc/);
  });

  it('rotates on demand with nothing moved — a mis-configured live instance', async () => {
    const existing = await mintedRecord(DERIVED);
    const decision = await resolveClaimFpc({ existing, inputs: DERIVED, binding: BINDING, rotate: true, env: 'dev' });
    expect(decision.action).toBe('rotate');
    expect(decision.record.epoch).toBe(1);
    expect(decision.record.beneficiary).not.toBe(existing.beneficiary);
  });

  it('rotates to a fresh address when a constant moved, bumping the epoch', async () => {
    const existing = await mintedRecord(DERIVED);
    const moved = { ...BINDING, accountRegistry: `0x${'cd'.repeat(20)}` };
    const decision = await resolveClaimFpc({ existing, inputs: DERIVED, binding: moved, rotate: true, env: 'dev' });
    expect(decision.action).toBe('rotate');
    expect(decision.record.epoch).toBe(1);
    expect(decision.record.bindingFingerprint).toBe(bindingFingerprint(moved));
  });
});

describe('validateBinding', () => {
  it('refuses a zero account factory rather than welding it into a one-shot config', async () => {
    await expect(
      resolveClaimFpc({
        inputs: SEEDED,
        binding: { ...BINDING, accountFactory: `0x${'00'.repeat(20)}` },
        rotate: false,
        env: 'prod',
      }),
    ).rejects.toThrow(/accountFactory is the zero address/);
  });

  it('names the seed slot, since that is the fix on a profile with no account abstraction', async () => {
    await expect(
      resolveClaimFpc({
        inputs: SEEDED,
        binding: { ...BINDING, accountFactory: `0x${'00'.repeat(20)}` },
        rotate: false,
        env: 'prod',
      }),
    ).rejects.toThrow(/seed resolver\/account-factory/);
  });
});
