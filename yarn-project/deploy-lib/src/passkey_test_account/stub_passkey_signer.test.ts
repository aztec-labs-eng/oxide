import { Fr } from '@aztec-labs/aztec.js/fields';

import { verifyWebAuthnAuth } from '@oxide/enclave-lib/account_address.js';

import { describe, expect, it } from '@jest/globals';

import { StubPasskeySigner } from './stub_passkey_signer.js';

// The same vector is pinned in `noir-projects/oxide_lib/src/webauthn.nr` (`ts_assertion_verifies`) and in
// `oxide-lib/src/account_address.test.ts`. Regenerate all three together if the assertion layout changes.
// A counting pattern, repeated four times. It is a dummy scalar, not a key with value.
const TEST_PRIVATE_KEY = BigInt(`0x${'0123456789abcdef'.repeat(4)}`);
const TEST_CHALLENGE = Fr.fromString('0x18380a3a4dec4daa04fe30592fa1f43bce1fb7e07fbcf136954ce1d9ce76cf98');
const PINNED_SIGNATURE =
  'cc373c505a3e689a64d0548f0766e6f5f368d1570fe03819d818b9eeb077531a61e59a8c9c0c7e38cbee296f44df3be18dec796c3c0123edc9d1ee8992f003d9';

describe('StubPasskeySigner', () => {
  it('reproduces the assertion pinned in the Noir tests', () => {
    const signer = StubPasskeySigner.fromPrivateKey(TEST_PRIVATE_KEY);
    expect(signer.publicKey.x.toString('hex')).toEqual(
      'd8cd12ea5c67f2f8a00c1124893edcfa6754c4d6cede6be13bdf2295c810a97f',
    );
    expect(signer.publicKey.y.toString('hex')).toEqual(
      'a5a89d2d2a360c0ca9a4d6c7c9ed4b28d3e199d6627f2e696d689c310a5b0f48',
    );

    const assertion = signer.signAt(TEST_CHALLENGE, 7);
    expect(assertion.clientDataJSON.toString('utf8')).toEqual(
      '{"type":"webauthn.get","challenge":"GDgKOk3sTaoE_jBZL6H0O84ft-B_vPE2lUzh2c52z5g","origin":"https://stub.passkey.test","crossOrigin":false}',
    );
    expect(assertion.authenticatorData.toString('hex')).toEqual(
      '06cc72c2e66ce5754ea5792ba3919b3e4935e7019a1723e25cabde1134efc6f90500000007',
    );
    expect(assertion.signature.toString('hex')).toEqual(PINNED_SIGNATURE);
  });

  it('produces assertions the TS verifier accepts and binds them to the message', async () => {
    const signer = StubPasskeySigner.fromSecret(Fr.random());
    const message = Fr.random();
    const assertion = await signer.sign(message);
    expect(await verifyWebAuthnAuth(signer.publicKey, message, assertion)).toBe(true);
    expect(await verifyWebAuthnAuth(signer.publicKey, Fr.random(), assertion)).toBe(false);
  });
});
