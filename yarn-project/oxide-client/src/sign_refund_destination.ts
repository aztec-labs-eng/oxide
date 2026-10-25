/**
 * Signs a refund destination in either signing mode. See
 * [Refund destination signature](../../../engineering-design-docs/oxide.md#refund-destination-signature) for what each
 * mode signs.
 *
 * The fallback-key signature mirrors the in-circuit challenge construction exactly, so that it verifies in
 * `refund_lib::assert_valid_refund_destination_signature`.
 *
 * This module does not use the generated contract bindings, so external clients can import it.
 */
import { Grumpkin } from '@aztec-labs/foundation/crypto/grumpkin';
import { poseidon2Hash } from '@aztec-labs/foundation/crypto/poseidon';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { GrumpkinScalar, type Point } from '@aztec-labs/foundation/curves/grumpkin';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { derivePublicKeyFromSecretKey } from '@aztec-labs/stdlib/keys';

import { getUserPayloadHash } from '@oxide/oxide-lib/content_hash.js';
import { SCHNORR_CHALLENGE_DST } from '@oxide/oxide-lib/grumpkin_schnorr_signature.js';
import { normalizeP256Signature } from '@oxide/oxide-lib/p256_signature.js';
import {
  type RefundDestinationSignature,
  type RefundDestinationSigner,
  type RefundOwner,
  assertValidRefundDestinationSignature,
  computeRefundCommitment,
} from '@oxide/oxide-lib/refund_destination_signature.js';
import type { GrumpkinPoseidonSignature } from '@oxide/oxide-lib/types.js';

import { PermanentError } from './errors.js';

const TWO_POW_128 = 1n << 128n;

/** Throw a `PermanentError` unless a key that `owner` commits to signed `executor` with `userPayloadHash`. */
export async function assertOwnerSignedRefundDestination(
  owner: RefundOwner,
  executor: EthAddress,
  userPayloadHash: Fr,
  signature: RefundDestinationSignature,
): Promise<void> {
  try {
    await assertValidRefundDestinationSignature(
      owner.address,
      owner.publicKeys,
      owner.instance,
      executor,
      userPayloadHash,
      signature,
    );
  } catch (err) {
    throw new PermanentError(err instanceof Error ? err.message : String(err));
  }
}

/**
 * Signs every refund to `executor` with `userPayloadHash`. In passkey mode, the passkey signs once.
 *
 * A wallet can save the signature (see `RefundDestinationSignatureSchema` of `@oxide/oxide-lib/types.js`) and pass it
 * to each refund.
 */
export async function signRefundDestination(args: {
  signer: RefundDestinationSigner;
  executor: EthAddress;
  userPayloadHash: Fr;
}): Promise<RefundDestinationSignature> {
  const { signer, executor, userPayloadHash } = args;
  const refundCommitment = await computeRefundCommitment(executor, userPayloadHash);

  if (signer.kind === 'fallbackKey') {
    const fbpkM = await derivePublicKeyFromSecretKey(signer.fbskM);
    return {
      kind: 'fallbackKey',
      fbpkM,
      fallbackSignature: await signGrumpkinSchnorrPoseidon(signer.fbskM, fbpkM, refundCommitment),
    };
  }

  const webauthn = await signer.passkeySigner.sign(refundCommitment);

  // ECDSA signatures are malleable: `(r, s)` and `(r, n - s)` authorize the same thing. The circuit accepts only the
  // canonical low-s form, and an authenticator can emit either form.
  const signature = normalizeP256Signature(webauthn.signature);
  if (signature === undefined) {
    throw new PermanentError('passkey signature is not a P-256 signature, expected 64 bytes with r and s in [1, n)');
  }

  return {
    kind: 'passkey',
    passkey: signer.passkeySigner.publicKey,
    passkeySet: signer.passkeySet,
    webauthn: { ...webauthn, signature },
  };
}

/** Signs every refund to the executor of `executorCall` with its payload. */
export function signRefundDestinationOf(
  signer: RefundDestinationSigner,
  executorCall: { executor: EthAddress; userPayload: Buffer },
): Promise<RefundDestinationSignature> {
  return signRefundDestination({
    signer,
    executor: executorCall.executor,
    userPayloadHash: getUserPayloadHash(executorCall.userPayload),
  });
}

/**
 * Grumpkin-Schnorr-Poseidon2 signing core. Produces a signature `(s, e)` over `message` under `privateKey`, matching
 * the noir-lang/schnorr v0.4.0 verifier.
 *
 * Challenge construction (mirrors noir-lang/schnorr v0.4.0):
 *   R = k * G                                  (k random, nonzero)
 *   e = poseidon2_hash([SCHNORR_CHALLENGE_DST, R.x, PK.x, PK.y, message])
 *   s = k - e * sk   (mod grumpkin scalar order)
 */
async function signGrumpkinSchnorrPoseidon(
  privateKey: GrumpkinScalar,
  publicKey: Point,
  message: Fr,
): Promise<GrumpkinPoseidonSignature> {
  // k = random nonzero nonce
  let k = GrumpkinScalar.random();
  while (k.isZero()) {
    k = GrumpkinScalar.random();
  }

  // R = k * G
  const R = await Grumpkin.mul(Grumpkin.generator, k);

  // e = poseidon2_hash([SCHNORR_CHALLENGE_DST, R.x, PK.x, PK.y, message])
  const e = await poseidon2Hash([SCHNORR_CHALLENGE_DST, R.x, publicKey.x, publicKey.y, message]);

  // s = k - e * sk (mod grumpkin scalar order)
  const order = GrumpkinScalar.MODULUS;
  const eBig = e.toBigInt();
  const kBig = k.toBigInt();
  const skBig = privateKey.toBigInt();
  const sBig = (((kBig - ((eBig * skBig) % order)) % order) + order) % order;

  const s = new GrumpkinScalar(sBig);

  return {
    sLo: s.lo,
    sHi: s.hi,
    eLo: new Fr(eBig & (TWO_POW_128 - 1n)),
    eHi: new Fr(eBig >> 128n),
  };
}
