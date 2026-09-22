import {
  type UserRecordArg,
  accountPersonalSignHash,
  buildNameClaimTypedData,
  consentDigest,
  decodeRegistrationIntentData,
  encodeRegistrationRecord,
} from '@oxide/l1-contracts';

import { describe, expect, test } from '@jest/globals';
import { type Hex, recoverAddress, recoverTypedDataAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { buildRegistrationByDepositAuth } from './registration.js';

const CHAIN_ID = 11_155_111n;
const NAME_REGISTRY = '0x4444444444444444444444444444444444444444' as const;
const METADATA_REGISTRY = '0x5555555555555555555555555555555555555555' as const;
const OWNER = '0x1111111111111111111111111111111111111111' as const;
const BENEFICIARY = '0x6666666666666666666666666666666666666666' as const;
const REGISTRATION_FEE = 5n;
const NAME_HASH = `0x${'aa'.repeat(32)}` as Hex;
const SIPA_FACTORY = '0x7777777777777777777777777777777777777777' as const;
const IMPLEMENTATION = '0x8888888888888888888888888888888888888888' as const;
const RECOVERY_COMMITMENT = `0x${'00'.repeat(12)}${'99'.repeat(20)}` as Hex;
const BOOTSTRAP = privateKeyToAccount(`0x${'11'.repeat(32)}`);
const DOMAIN_OWNER = privateKeyToAccount(`0x${'22'.repeat(32)}`);

const RECORD: UserRecordArg = {
  l2Address: `0x${'bb'.repeat(32)}`,
  rollupVersion: 7n,
  bn254Key: { xIm: 11n, xRe: 22n, yIm: 33n, yRe: 44n },
  resolverOperator: '0x2222222222222222222222222222222222222222',
};

const ARGS = {
  chainId: CHAIN_ID,
  nameRegistry: NAME_REGISTRY,
  metadataRegistry: METADATA_REGISTRY,
  owner: OWNER,
  nameHash: NAME_HASH,
  record: RECORD,
  fee: REGISTRATION_FEE,
  beneficiary: BENEFICIARY,
  recipientCommitment: `0x${'cc'.repeat(32)}` as Hex,
  namePortalRecipient: `0x${'00'.repeat(32)}` as Hex,
  sipaFactory: SIPA_FACTORY,
  implementation: IMPLEMENTATION,
  recoveryCommitment: RECOVERY_COMMITMENT,
  rollupVersion: 7n,
  resweepable: false,
  bootstrap: BOOTSTRAP,
  domainOwner: DOMAIN_OWNER,
  nonce: 42n,
  deadline: 1_000_000n,
};

describe('buildRegistrationByDepositAuth', () => {
  test('the consent signature recovers to the bootstrap key over the account-wrapped consent digest', async () => {
    const auth = await buildRegistrationByDepositAuth(ARGS);
    const digest = consentDigest(
      encodeRegistrationRecord(OWNER, NAME_HASH, RECORD),
      CHAIN_ID,
      METADATA_REGISTRY,
      auth.sipa,
    );
    const wrapped = accountPersonalSignHash(OWNER, Number(CHAIN_ID), digest);
    expect(await recoverAddress({ hash: wrapped, signature: auth.consentSig })).toBe(BOOTSTRAP.address);
  });

  test('the domain auth recovers to the domain owner over the NameClaim typed data', async () => {
    const auth = await buildRegistrationByDepositAuth(ARGS);
    const typedData = buildNameClaimTypedData({
      chainId: CHAIN_ID,
      nameRegistry: NAME_REGISTRY,
      nameHash: NAME_HASH,
      userAddress: OWNER,
      nonce: ARGS.nonce,
      deadline: ARGS.deadline,
    });
    expect(await recoverTypedDataAddress({ ...typedData, signature: auth.domainAuth.signature })).toBe(
      DOMAIN_OWNER.address,
    );
    expect(auth.domainAuth.nonce).toBe(ARGS.nonce);
    expect(auth.domainAuth.deadline).toBe(ARGS.deadline);
  });

  test('the registration data decodes back to the intent', async () => {
    const auth = await buildRegistrationByDepositAuth(ARGS);
    expect(decodeRegistrationIntentData(auth.registrationData)).toEqual({
      owner: OWNER,
      nameHash: NAME_HASH,
      record: RECORD,
      fee: REGISTRATION_FEE,
      beneficiary: BENEFICIARY,
      recipientCommitment: ARGS.recipientCommitment,
      namePortalRecipient: ARGS.namePortalRecipient,
    });
  });

  // The consent binds the settling SIPA, and the SIPA commits to the whole intent, so a consent cannot be
  // lifted onto a settlement that pays somewhere else.
  test('a different payment routing moves the SIPA and voids the consent', async () => {
    const a = await buildRegistrationByDepositAuth(ARGS);
    const b = await buildRegistrationByDepositAuth({ ...ARGS, recipientCommitment: `0x${'dd'.repeat(32)}` as Hex });
    expect(b.registrationData).not.toBe(a.registrationData);
    expect(b.sipa).not.toBe(a.sipa);
    expect(b.consentSig).not.toBe(a.consentSig);
  });
});
