// TS mirror of noir-projects/resolver_circuit and oxide_lib/content_hash.nr, pinned by the
// shared test vector in resolution.test.ts. Changes here must be mirrored in the Noir sources.
import { toBufferBE } from '@aztec/foundation/bigint-buffer';
import { sha256ToField } from '@aztec/foundation/crypto/sha256';
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecAddress } from '@aztec/stdlib/aztec-address';

import { secp256k1 } from './libsecp256k1.js';
import { Secp256k1Point } from './secp256k1_point.js';

export const MAX_NONCE = 1_000_000;

export const DOM_SEP_STEALTH_K: Fr = sha256ToField([Buffer.from('OXIDE_STEALTH_RESOLUTION', 'ascii')]);

export const RECIPIENT_HASH_DOMAIN_MAGIC = Buffer.from('OXIDE_BRIDGE_V1\0', 'ascii');

/**
 * Computes the scalar `k = H(DOM_SEP_STEALTH_K, day, nonce)` used to tweak the private key
 * (via `privateKeyTweakMul`) before the ECDH step in {@link computeSharedSecret}. "Tweak" is
 * libsecp256k1's term for a public, deterministic scalar that modifies an existing key — this
 * value is not itself a key or a secret.
 *
 * A BN254 digest fits the secp256k1 scalar field, so the reinterpretation never reduces.
 */
function computeStealthTweak(day: number, nonce: number): Buffer {
  assertU32(day, 'day');
  assertU32(nonce, 'nonce');
  if (nonce >= MAX_NONCE) {
    throw new Error(`nonce out of range: ${nonce} >= ${MAX_NONCE}`);
  }
  const digest = sha256ToField([
    DOM_SEP_STEALTH_K.toBuffer(),
    toBufferBE(BigInt(day), 32),
    toBufferBE(BigInt(nonce), 32),
  ]);
  return digest.toBuffer();
}

export function computeSharedSecret(
  userPublicKey: Secp256k1Point,
  resolverPrivateKey: Uint8Array,
  day: number,
  nonce: number,
): Fr {
  const k = computeStealthTweak(day, nonce);
  userPublicKey.assertOnCurve();
  if (resolverPrivateKey.length !== 32 || !secp256k1.privateKeyVerify(resolverPrivateKey)) {
    throw new Error('private key not in field');
  }
  // privateKeyTweakMul works in place, so we pass a copy.
  const combinedScalar = secp256k1.privateKeyTweakMul(Buffer.from(resolverPrivateKey), k);
  const sharedPoint = secp256k1.publicKeyTweakMul(userPublicKey.toSec1(), combinedScalar, false);
  return sha256ToField([Buffer.from(sharedPoint.subarray(1, 65))]);
}

export function deriveRecipientHash(sharedSecret: Fr, recipientL2Address: AztecAddress): Fr {
  return sha256ToField([RECIPIENT_HASH_DOMAIN_MAGIC, sharedSecret.toBuffer(), recipientL2Address.toBuffer()]);
}

// Derives a recovery address whose private key that is defined as `userPrivateKey + sharedSecret mod n`, is computable
// only by the user.
export function deriveRecoveryAddress(userPublicKey: Secp256k1Point, sharedSecret: Fr): EthAddress {
  userPublicKey.assertOnCurve();
  // A BN254 field element always fits the secp256k1 scalar field, so no reduction is needed.
  const tweak = sharedSecret.toBuffer();
  const recoveryPoint =
    sharedSecret.toBigInt() === 0n
      ? userPublicKey
      : Secp256k1Point.fromSec1(secp256k1.publicKeyTweakAdd(userPublicKey.toSec1(), tweak, false));
  return recoveryPoint.toEthAddress();
}

function assertU32(value: number, name: string) {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new Error(`${name} is not a u32: ${value}`);
  }
}
