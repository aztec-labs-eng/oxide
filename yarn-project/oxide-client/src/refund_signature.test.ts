/**
 * `buildRefundAuthorization` is the single point where a passkey assertion enters the refund flow, so it is where the
 * P-256 signature becomes canonical. These tests pin that: what the signer emits is normalised, and bytes that are not
 * a signature stop the flow.
 */
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { PublicKeys } from '@aztec-labs/stdlib/keys';

import {
  type PasskeyPublicKey,
  type PasskeySigner,
  type WebAuthnAuth,
  computeAccountAddress,
  computePasskeyHash,
  computePasskeySetImmutablesHash,
  computePasskeySetSlots,
  passkeySetSlots,
} from '@oxide/oxide-lib/account_address.js';
import type { PasskeyRefundAuthorizer, RefundOwner } from '@oxide/oxide-lib/refund_authorization.js';

import { describe, expect, it } from '@jest/globals';

import { PermanentError } from './errors.js';
import { assertRefundOwner, buildRefundAuthorization } from './refund_signature.js';

// The two forms of one P-256 signature: `s_low + s_high` is the curve order, and only `s_low` is at most half of it.
const R = 'cc373c505a3e689a64d0548f0766e6f5f368d1570fe03819d818b9eeb077531a';
const S_LOW = '61e59a8c9c0c7e38cbee296f44df3be18dec796c3c0123edc9d1ee8992f003d9';
const S_HIGH = '9e1a657263f381c83411d690bb20c41e2efa81416b167a9729e7dc3969732178';

const LOW_S_SIGNATURE = Buffer.from(R + S_LOW, 'hex');
const HIGH_S_SIGNATURE = Buffer.from(R + S_HIGH, 'hex');

const PASSKEY: PasskeyPublicKey = { x: Buffer.alloc(32, 1), y: Buffer.alloc(32, 2) };

/**
 * A signer that always returns the same assertion. `buildRefundAuthorization` verifies nothing, so only `signature`
 * has to be realistic.
 */
function fakeSigner(signature: Buffer): PasskeySigner {
  return {
    publicKey: PASSKEY,
    sign: (_message: Fr): Promise<WebAuthnAuth> =>
      Promise.resolve({
        authenticatorData: Buffer.alloc(37, 3),
        clientDataJSON: Buffer.from('{"type":"webauthn.get"}', 'utf8'),
        signature,
      }),
  };
}

describe('buildRefundAuthorization', () => {
  it('normalises a high-s signature from the authenticator', async () => {
    const authorizer = await onePasskeyAuthorizer(fakeSigner(HIGH_S_SIGNATURE));
    const auth = await buildRefundAuthorization(authorizer, new Fr(7));

    expect(auth.kind).toEqual('passkey');
    if (auth.kind !== 'passkey') {
      throw new Error('unreachable');
    }
    expect(auth.webauthn.signature).toEqual(LOW_S_SIGNATURE);
  });

  it('leaves a low-s signature unchanged', async () => {
    const authorizer = await onePasskeyAuthorizer(fakeSigner(LOW_S_SIGNATURE));
    const auth = await buildRefundAuthorization(authorizer, new Fr(7));

    expect(auth.kind).toEqual('passkey');
    if (auth.kind !== 'passkey') {
      throw new Error('unreachable');
    }
    expect(auth.webauthn.signature).toEqual(LOW_S_SIGNATURE);
  });

  it('rejects a malformed signature permanently', async () => {
    const authorizer = await onePasskeyAuthorizer(fakeSigner(Buffer.alloc(32)));

    await expect(buildRefundAuthorization(authorizer, new Fr(7))).rejects.toThrow(PermanentError);
  });

  it('carries the passkey set of the account', async () => {
    const passkeyHash = await computePasskeyHash(PASSKEY);
    const passkeySet = passkeySetSlots([new Fr(9), passkeyHash]);
    const auth = await buildRefundAuthorization(
      { kind: 'passkey', signer: fakeSigner(LOW_S_SIGNATURE), passkeySet },
      new Fr(7),
    );

    if (auth.kind !== 'passkey') {
      throw new Error('unreachable');
    }
    expect(auth.passkeySet).toEqual(passkeySet);
  });
});

describe('assertRefundOwner', () => {
  it('accepts an owner whose signer is in its passkey set', async () => {
    const passkeyHash = await computePasskeyHash(PASSKEY);
    const owner = await passkeyOwner(passkeySetSlots([new Fr(9), passkeyHash]));

    await expect(assertRefundOwner(owner)).resolves.toBeUndefined();
  });

  it('rejects a signer outside the passkey set permanently', async () => {
    const owner = await passkeyOwner(passkeySetSlots([new Fr(9), new Fr(10)]));

    await expect(assertRefundOwner(owner)).rejects.toThrow(PermanentError);
  });
});

async function onePasskeyAuthorizer(signer: PasskeySigner): Promise<PasskeyRefundAuthorizer> {
  const passkeySet = await computePasskeySetSlots([signer.publicKey]);
  return { kind: 'passkey', signer, passkeySet };
}

async function passkeyOwner(passkeySet: Fr[]): Promise<RefundOwner> {
  const publicKeys = PublicKeys.default();
  const instance = {
    contractClassId: new Fr(1),
    salt: new Fr(2),
    initializationHash: new Fr(3),
    deployer: AztecAddress.ZERO,
  };
  const immutablesHash = await computePasskeySetImmutablesHash(passkeySet);
  const address = await computeAccountAddress(publicKeys, instance, immutablesHash);
  return {
    address,
    publicKeys,
    instance,
    authorizer: { kind: 'passkey', signer: fakeSigner(LOW_S_SIGNATURE), passkeySet },
  };
}
