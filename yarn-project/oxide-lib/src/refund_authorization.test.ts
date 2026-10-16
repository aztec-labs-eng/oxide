import { Fr } from '@aztec-labs/aztec.js/fields';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { PublicKeys } from '@aztec-labs/stdlib/keys';

import { describe, expect, it } from '@jest/globals';

import {
  type AccountInstancePreimage,
  type PasskeyPublicKey,
  type WebAuthnAuth,
  computeAccountAddress,
  computePasskeyImmutablesHash,
  computePasskeySetImmutablesHash,
  passkeySetSlots,
} from './account_address.js';
import { MAX_ACCOUNT_PASSKEYS } from './oxide_constants.gen.js';
import { type PasskeyRefundAuthorization, verifyRefundAuthorization } from './refund_authorization.js';

// The assertion pinned in `account_address.test.ts` and `oxide_lib::webauthn`: `TEST_PASSKEY` signs `TEST_MESSAGE`.
const TEST_PASSKEY: PasskeyPublicKey = {
  x: Buffer.from('d8cd12ea5c67f2f8a00c1124893edcfa6754c4d6cede6be13bdf2295c810a97f', 'hex'),
  y: Buffer.from('a5a89d2d2a360c0ca9a4d6c7c9ed4b28d3e199d6627f2e696d689c310a5b0f48', 'hex'),
};
const TEST_MESSAGE = Fr.fromString('0x18380a3a4dec4daa04fe30592fa1f43bce1fb7e07fbcf136954ce1d9ce76cf98');
const TEST_ASSERTION: WebAuthnAuth = {
  authenticatorData: Buffer.from('06cc72c2e66ce5754ea5792ba3919b3e4935e7019a1723e25cabde1134efc6f90500000007', 'hex'),
  clientDataJSON: Buffer.from(
    '{"type":"webauthn.get","challenge":"GDgKOk3sTaoE_jBZL6H0O84ft-B_vPE2lUzh2c52z5g","origin":"https://stub.passkey.test","crossOrigin":false}',
    'utf8',
  ),
  signature: Buffer.from(
    'cc373c505a3e689a64d0548f0766e6f5f368d1570fe03819d818b9eeb077531a61e59a8c9c0c7e38cbee296f44df3be18dec796c3c0123edc9d1ee8992f003d9',
    'hex',
  ),
};
// The passkey immutables hash of another passkey of the set.
const OTHER_PASSKEY_HASH = Fr.fromString('0x0689c6b6a28fe596ddfef7e415ffdfab45aca28a67d442ee9f59aa0952788e9c');

const INSTANCE: AccountInstancePreimage = {
  contractClassId: new Fr(0x1234),
  salt: new Fr(0x5678),
  initializationHash: new Fr(0x9abc),
  deployer: AztecAddress.ZERO,
};

async function setOwner() {
  const publicKeys = PublicKeys.default();
  const passkeyHash = await computePasskeyImmutablesHash(TEST_PASSKEY);
  const slots = passkeySetSlots([OTHER_PASSKEY_HASH, passkeyHash]);
  const owner = await computeAccountAddress(publicKeys, INSTANCE, await computePasskeySetImmutablesHash(slots));
  const index = slots.findIndex(slot => slot.equals(passkeyHash));
  return { publicKeys, owner, slots, index };
}

function auth(passkeySet?: Fr[], passkeyIndex?: number): PasskeyRefundAuthorization {
  return { kind: 'passkey', passkey: TEST_PASSKEY, webauthn: TEST_ASSERTION, passkeySet, passkeyIndex };
}

describe('verifyRefundAuthorization with a passkey set', () => {
  it('accepts a passkey of the owner set', async () => {
    const { publicKeys, owner, slots, index } = await setOwner();
    expect(await verifyRefundAuthorization(publicKeys, INSTANCE, owner, TEST_MESSAGE, auth(slots, index))).toBe(true);
  });

  it('rejects a slot that does not hold the passkey', async () => {
    const { publicKeys, owner, slots, index } = await setOwner();
    expect(await verifyRefundAuthorization(publicKeys, INSTANCE, owner, TEST_MESSAGE, auth(slots, 1 - index))).toBe(
      false,
    );
  });

  it('rejects a one-passkey authorization for a set owner', async () => {
    const { publicKeys, owner } = await setOwner();
    expect(await verifyRefundAuthorization(publicKeys, INSTANCE, owner, TEST_MESSAGE, auth())).toBe(false);
  });

  it('reads an all-zero set as one passkey, as the circuits do', async () => {
    const publicKeys = PublicKeys.default();
    const owner = await computeAccountAddress(publicKeys, INSTANCE, await computePasskeyImmutablesHash(TEST_PASSKEY));
    const zeroSet = Array.from({ length: MAX_ACCOUNT_PASSKEYS }, () => Fr.ZERO);
    expect(await verifyRefundAuthorization(publicKeys, INSTANCE, owner, TEST_MESSAGE, auth())).toBe(true);
    expect(await verifyRefundAuthorization(publicKeys, INSTANCE, owner, TEST_MESSAGE, auth(zeroSet, 0))).toBe(true);
  });
});
