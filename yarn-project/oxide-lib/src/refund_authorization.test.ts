import { Fr } from '@aztec-labs/aztec.js/fields';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { PublicKeys } from '@aztec-labs/stdlib/keys';

import { describe, expect, it } from '@jest/globals';

import {
  type AccountInstancePreimage,
  computeAccountAddress,
  computePasskeyHash,
  computePasskeySetImmutablesHash,
  computePasskeySetSlots,
  passkeySetSlots,
} from './account_address.js';
import { type PasskeyRefundAuthorization, verifyRefundAuthorization } from './refund_authorization.js';
import { TEST_ASSERTION, TEST_CHALLENGE, TEST_PASSKEY } from './testing/webauthn_vector.js';

const OTHER_PASSKEY_HASH = new Fr(9);

const INSTANCE: AccountInstancePreimage = {
  contractClassId: new Fr(0x1234),
  salt: new Fr(0x5678),
  initializationHash: new Fr(0x9abc),
  deployer: AztecAddress.ZERO,
};

describe('verifyRefundAuthorization with a passkey set', () => {
  it('accepts a passkey of the owner set', async () => {
    const { publicKeys, owner, slots } = await setOwner();
    expect(await verifyRefundAuthorization(publicKeys, INSTANCE, owner, TEST_CHALLENGE, auth(slots))).toBe(true);
  });

  it('rejects a passkey outside the owner set', async () => {
    const publicKeys = PublicKeys.default();
    const slots = passkeySetSlots([OTHER_PASSKEY_HASH]);
    const immutablesHash = await computePasskeySetImmutablesHash(slots);
    const owner = await computeAccountAddress(publicKeys, INSTANCE, immutablesHash);
    expect(await verifyRefundAuthorization(publicKeys, INSTANCE, owner, TEST_CHALLENGE, auth(slots))).toBe(false);
  });

  it('rejects a passkey set the owner does not commit to', async () => {
    const { publicKeys, owner } = await setOwner();
    const onePasskeySet = await computePasskeySetSlots([TEST_PASSKEY]);
    expect(await verifyRefundAuthorization(publicKeys, INSTANCE, owner, TEST_CHALLENGE, auth(onePasskeySet))).toBe(
      false,
    );
  });
});

async function setOwner() {
  const publicKeys = PublicKeys.default();
  const passkeyHash = await computePasskeyHash(TEST_PASSKEY);
  const slots = passkeySetSlots([OTHER_PASSKEY_HASH, passkeyHash]);
  const immutablesHash = await computePasskeySetImmutablesHash(slots);
  const owner = await computeAccountAddress(publicKeys, INSTANCE, immutablesHash);
  return { publicKeys, owner, slots };
}

function auth(passkeySet: Fr[]): PasskeyRefundAuthorization {
  return { kind: 'passkey', passkey: TEST_PASSKEY, webauthn: TEST_ASSERTION, passkeySet };
}
