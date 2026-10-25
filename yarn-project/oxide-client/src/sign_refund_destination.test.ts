import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { jsonParseWithSchema, jsonStringify } from '@aztec-labs/foundation/json-rpc';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { PublicKeys, deriveKeys } from '@aztec-labs/stdlib/keys';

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
import {
  type PasskeyRefundDestinationSignature,
  type PasskeyRefundDestinationSigner,
  type RefundDestinationSignature,
  type RefundOwner,
  assertValidRefundDestinationSignature,
  computeRefundCommitment,
} from '@oxide/oxide-lib/refund_destination_signature.js';
import {
  TEST_EXECUTOR,
  TEST_USER_PAYLOAD_HASH,
  TEST_WEBAUTHN,
} from '@oxide/oxide-lib/testing/refund_destination_vector.js';
import { TEST_PASSKEY } from '@oxide/oxide-lib/testing/webauthn_vector.js';
import { RefundDestinationSignatureSchema } from '@oxide/oxide-lib/types.js';

import { describe, expect, it } from '@jest/globals';

import { PermanentError } from './errors.js';
import { assertOwnerSignedRefundDestination, signRefundDestination } from './sign_refund_destination.js';

// The two forms of one P-256 signature: `s_low + s_high` is the curve order, and only `s_low` is at most half of it.
const R = 'cc373c505a3e689a64d0548f0766e6f5f368d1570fe03819d818b9eeb077531a';
const S_LOW = '61e59a8c9c0c7e38cbee296f44df3be18dec796c3c0123edc9d1ee8992f003d9';
const S_HIGH = '9e1a657263f381c83411d690bb20c41e2efa81416b167a9729e7dc3969732178';

const LOW_S_SIGNATURE = Buffer.from(R + S_LOW, 'hex');
const HIGH_S_SIGNATURE = Buffer.from(R + S_HIGH, 'hex');

const PASSKEY: PasskeyPublicKey = { x: Buffer.alloc(32, 1), y: Buffer.alloc(32, 2) };
const EXECUTOR = EthAddress.fromField(new Fr(0xe5ec));
const USER_PAYLOAD_HASH = new Fr(0x9a71);

/**
 * A signer that always returns the same assertion and records the messages it signs. `signRefundDestination` verifies
 * nothing, so only `signature` has to be realistic.
 */
function fakeSigner(signature: Buffer): PasskeySigner & { messages: Fr[] } {
  const messages: Fr[] = [];
  return {
    publicKey: PASSKEY,
    messages,
    sign: (message: Fr): Promise<WebAuthnAuth> => {
      messages.push(message);
      return Promise.resolve({
        authenticatorData: Buffer.alloc(37, 3),
        clientDataJSON: Buffer.from('{"type":"webauthn.get"}', 'utf8'),
        signature,
      });
    },
  };
}

describe('signRefundDestination', () => {
  it('normalises a high-s signature from the authenticator', async () => {
    const signature = await signRefundDestination({
      signer: await onePasskeySigner(fakeSigner(HIGH_S_SIGNATURE)),
      executor: EXECUTOR,
      userPayloadHash: USER_PAYLOAD_HASH,
    });
    expect(passkeyMode(signature).webauthn.signature).toEqual(LOW_S_SIGNATURE);
  });

  it('leaves a low-s signature unchanged', async () => {
    const signature = await signRefundDestination({
      signer: await onePasskeySigner(fakeSigner(LOW_S_SIGNATURE)),
      executor: EXECUTOR,
      userPayloadHash: USER_PAYLOAD_HASH,
    });
    expect(passkeyMode(signature).webauthn.signature).toEqual(LOW_S_SIGNATURE);
  });

  it('rejects a malformed signature permanently', async () => {
    const signer = await onePasskeySigner(fakeSigner(Buffer.alloc(32)));
    await expect(
      signRefundDestination({ signer, executor: EXECUTOR, userPayloadHash: USER_PAYLOAD_HASH }),
    ).rejects.toThrow(PermanentError);
  });

  it('carries the passkey set of the account', async () => {
    const passkeyHash = await computePasskeyHash(PASSKEY);
    const passkeySet = passkeySetSlots([new Fr(9), passkeyHash]);
    const signature = await signRefundDestination({
      signer: { kind: 'passkey', passkeySigner: fakeSigner(LOW_S_SIGNATURE), passkeySet },
      executor: EXECUTOR,
      userPayloadHash: USER_PAYLOAD_HASH,
    });
    expect(passkeyMode(signature).passkeySet).toEqual(passkeySet);
  });

  it('signs with the fallback key, and the signature verifies for its user payload hash only', async () => {
    const { masterFallbackSecretKey, publicKeys } = await deriveKeys(Fr.random());
    const instance = {
      contractClassId: new Fr(1),
      salt: new Fr(2),
      initializationHash: new Fr(3),
      deployer: AztecAddress.ZERO,
    };
    const owner = await computeAccountAddress(publicKeys, instance, Fr.ZERO);
    const signature = await signRefundDestination({
      signer: { kind: 'fallbackKey', fbskM: masterFallbackSecretKey },
      executor: EXECUTOR,
      userPayloadHash: USER_PAYLOAD_HASH,
    });
    const assertValid = (userPayloadHash: Fr) =>
      assertValidRefundDestinationSignature(owner, publicKeys, instance, EXECUTOR, userPayloadHash, signature);

    await expect(assertValid(USER_PAYLOAD_HASH)).resolves.toBeUndefined();
    await expect(assertValid(USER_PAYLOAD_HASH.add(Fr.ONE))).rejects.toThrow('invalid fallback-key signature');
  });

  it('asks the passkey once, over the refund commitment', async () => {
    const passkeySigner = fakeSigner(HIGH_S_SIGNATURE);
    const signer = { kind: 'passkey' as const, passkeySigner, passkeySet: await computePasskeySetSlots([PASSKEY]) };
    const signature = passkeyMode(
      await signRefundDestination({ signer, executor: EXECUTOR, userPayloadHash: USER_PAYLOAD_HASH }),
    );

    expect(passkeySigner.messages).toEqual([await computeRefundCommitment(EXECUTOR, USER_PAYLOAD_HASH)]);
    expect(signature.webauthn.signature).toEqual(LOW_S_SIGNATURE);
  });

  it('restores a signature that a wallet saved as JSON', async () => {
    const signer = await onePasskeySigner(fakeSigner(LOW_S_SIGNATURE));
    const signature = await signRefundDestination({ signer, executor: EXECUTOR, userPayloadHash: USER_PAYLOAD_HASH });

    expect(jsonParseWithSchema(jsonStringify(signature), RefundDestinationSignatureSchema)).toEqual(signature);
  });
});

describe('assertOwnerSignedRefundDestination', () => {
  it('accepts a signature by a passkey of the owner set', async () => {
    const { owner, signature } = await passkeyOwnerSignature([new Fr(9), await computePasskeyHash(TEST_PASSKEY)]);

    await expect(
      assertOwnerSignedRefundDestination(owner, TEST_EXECUTOR, TEST_USER_PAYLOAD_HASH, signature),
    ).resolves.toBeUndefined();
  });

  it('rejects a signature of another user payload permanently', async () => {
    const { owner, signature } = await passkeyOwnerSignature([new Fr(9), await computePasskeyHash(TEST_PASSKEY)]);

    await expect(
      assertOwnerSignedRefundDestination(owner, TEST_EXECUTOR, TEST_USER_PAYLOAD_HASH.add(Fr.ONE), signature),
    ).rejects.toStrictEqual(new PermanentError('invalid WebAuthn signature'));
  });

  it('rejects a passkey outside the owner set permanently', async () => {
    const { owner, signature } = await passkeyOwnerSignature([new Fr(9), new Fr(10)]);

    await expect(
      assertOwnerSignedRefundDestination(owner, TEST_EXECUTOR, TEST_USER_PAYLOAD_HASH, signature),
    ).rejects.toStrictEqual(new PermanentError("passkey is not in the owner's passkey set"));
  });
});

async function onePasskeySigner(passkeySigner: PasskeySigner): Promise<PasskeyRefundDestinationSigner> {
  return { kind: 'passkey', passkeySigner, passkeySet: await computePasskeySetSlots([passkeySigner.publicKey]) };
}

function passkeyMode(signature: RefundDestinationSignature): PasskeyRefundDestinationSignature {
  if (signature.kind !== 'passkey') {
    throw new Error('Expected a passkey signature');
  }
  return signature;
}

/** An owner that commits to `passkeyHashes`, and the pinned assertion by `TEST_PASSKEY` with that passkey set. */
async function passkeyOwnerSignature(
  passkeyHashes: Fr[],
): Promise<{ owner: RefundOwner; signature: PasskeyRefundDestinationSignature }> {
  const passkeySet = passkeySetSlots(passkeyHashes);
  const publicKeys = PublicKeys.default();
  const instance = {
    contractClassId: new Fr(1),
    salt: new Fr(2),
    initializationHash: new Fr(3),
    deployer: AztecAddress.ZERO,
  };
  const address = await computeAccountAddress(publicKeys, instance, await computePasskeySetImmutablesHash(passkeySet));
  return {
    owner: { address, publicKeys, instance },
    signature: { kind: 'passkey', passkey: TEST_PASSKEY, passkeySet, webauthn: TEST_WEBAUTHN },
  };
}
