import { Fr } from '@aztec-labs/aztec.js/fields';

import { MAX_ACCOUNT_PASSKEYS } from '@oxide/oxide-lib/oxide_constants.gen.js';
import { deriveRefundOwnerAddress } from '@oxide/oxide-lib/refund_authorization.js';

import { describe, expect, it } from '@jest/globals';

import { getPasskeyTestAccountData } from './passkey_test_account.js';
import { StubPasskeySigner } from './stub_passkey_signer.js';

describe('getPasskeyTestAccountData', () => {
  it('commits one passkey for an account without co-signers', async () => {
    const data = await getPasskeyTestAccountData(Fr.random(), Fr.random());
    expect(data.passkeySet).toBeUndefined();
    expect(await deriveRefundOwnerAddress(data.account)).toEqual(data.address);
  });

  it('commits a passkey set that each of its passkeys can authorize for', async () => {
    const data = await getPasskeyTestAccountData(Fr.random(), Fr.random(), [StubPasskeySigner.random()]);
    expect(data.passkeySet).toHaveLength(MAX_ACCOUNT_PASSKEYS);
    expect(await deriveRefundOwnerAddress(data.account)).toEqual(data.address);
    const coSigner = { kind: 'passkey' as const, signer: data.coSigners[0], passkeySet: data.passkeySet };
    expect(await deriveRefundOwnerAddress({ ...data.account, authorizer: coSigner })).toEqual(data.address);
  });
});
