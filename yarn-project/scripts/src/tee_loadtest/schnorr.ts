import { Fr, GrumpkinScalar } from '@aztec/aztec.js/fields';
import { Grumpkin } from '@aztec/foundation/crypto/grumpkin';
import { poseidon2Hash } from '@aztec/foundation/crypto/poseidon';

import type { GrumpkinPoseidonSignature } from '@oxide/oxide-lib/types.js';

// Must match SCHNORR_CHALLENGE_DST in oxide-lib/src/refund_auth.ts, which the enclave rebuilds the challenge with.
const SCHNORR_CHALLENGE_DST = Fr.fromString('0x024c76938ed06b8ec1d9094b1013d190baa4011372f0604643bda812a63b832e');
const TWO_POW_128 = 1n << 128n;

function splitScalar(value: bigint): { lo: Fr; hi: Fr } {
  return { lo: new Fr(value % TWO_POW_128), hi: new Fr(value / TWO_POW_128) };
}

/**
 * Sign a refund auth message the way `verifyGrumpkinPoseidonSignature` checks it: with `R = k·G` and
 * `e = H(dst, R.x, pk, msg)`, the verifier recomputes `R` as `s·G + e·pk`, so `s = k − e·sk` mod the Grumpkin
 * group order (`GrumpkinScalar.MODULUS`).
 */
export async function signGrumpkinPoseidon(
  secretKey: GrumpkinScalar,
  authMessage: Fr,
): Promise<GrumpkinPoseidonSignature> {
  const publicKey = await Grumpkin.mul(Grumpkin.generator, secretKey);
  const nonce = GrumpkinScalar.random();
  const r = await Grumpkin.mul(Grumpkin.generator, nonce);
  const e = await poseidon2Hash([SCHNORR_CHALLENGE_DST, r.x, publicKey.x, publicKey.y, authMessage]);

  const order = GrumpkinScalar.MODULUS;
  const s = (((nonce.toBigInt() - ((e.toBigInt() * secretKey.toBigInt()) % order)) % order) + order) % order;

  const sParts = splitScalar(s);
  const eParts = splitScalar(e.toBigInt());
  return { sLo: sParts.lo, sHi: sParts.hi, eLo: eParts.lo, eHi: eParts.hi };
}
