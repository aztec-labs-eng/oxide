/**
 * Shared utilities for the second-authorization-factor signature used by the escape-door circuits
 * and by the TEE. Each escape door requires a Grumpkin-Schnorr-Poseidon2 signature under the asset
 * owner's master tagging public key (`tpk_m`) over a domain-separated digest that binds the asset
 * being escaped and the L1 recipient. The Noir circuits verify this signature via
 * `noir-lang/schnorr` v0.4.0; the TEE verifies the same signature against the same digest as a
 * second, independent check.
 *
 * Domain separators must stay in lockstep with the corresponding Noir constants:
 *   - `DOM_SEP__UNPROCESSED_MESSAGE_AUTH` — `noir-projects/unprocessed_message_escape_door/src/main.nr`
 *
 * Challenge construction (mirrors noir-lang/schnorr v0.4.0):
 *   auth_message = poseidon2_hash_with_separator([signedHash, l1Recipient], DOM_SEP__<flow>)
 *   e' = poseidon2_hash([SCHNORR_CHALLENGE_DST, R.x, PK.x, PK.y, auth_message])  with R = s*G + e*PK
 *   accept iff e' == e
 */
import { Grumpkin } from '@aztec/foundation/crypto/grumpkin';
import { poseidon2Hash, poseidon2HashWithSeparator } from '@aztec/foundation/crypto/poseidon';
import { Fr } from '@aztec/foundation/curves/bn254';
import { GrumpkinScalar, Point } from '@aztec/foundation/curves/grumpkin';
import type { EthAddress } from '@aztec/foundation/eth-address';

import type { GrumpkinPoseidonSignature } from './types.js';

const TWO_POW_128 = 1n << 128n;

/**
 * Domain-separation tag baked into the `noir-lang/schnorr` v0.4.0 challenge hash. Pinned in the
 * Noir lib as `poseidon2_hash_bytes("schnorr_grumpkin_poseidon2")`; mirror the same constant
 * byte-for-byte here so we can replay the challenge offchain.
 */
const SCHNORR_CHALLENGE_DST = Fr.fromString('0x024c76938ed06b8ec1d9094b1013d190baa4011372f0604643bda812a63b832e');

/**
 * Domain separator for the per-deposit authorization message that gets signed under `tpk_m` for the
 * unprocessed-message escape door. Must stay in lockstep with `DOM_SEP__UNPROCESSED_MESSAGE_AUTH` in
 * `noir-projects/unprocessed_message_escape_door/src/main.nr`. Distinct from the frozen-notes and
 * frozen-message domain separators so a signature minted for one escape route cannot be replayed
 * in another.
 */
export const DOM_SEP__UNPROCESSED_MESSAGE_AUTH = 0xf40c5d55;

/**
 * Build the per-deposit authorization message the unprocessed-message escape-door circuit (and the
 * TEE) verify against. `messageHash` is the full L1->L2 message hash bound to a specific deposit;
 * `l1Recipient` is bound so an observed signature cannot be replayed against a different recipient.
 */
export function computeUnprocessedMessageExitAuthMessage(messageHash: Fr, l1Recipient: EthAddress): Promise<Fr> {
  return poseidon2HashWithSeparator([messageHash, l1Recipient.toField()], DOM_SEP__UNPROCESSED_MESSAGE_AUTH);
}

/**
 * Verify a Grumpkin-Schnorr-Poseidon2 signature `(s, e)` against `authMessage` under `publicKey`,
 * matching the `noir-lang/schnorr` v0.4.0 verifier. The caller is responsible for constructing
 * `authMessage` via the appropriate domain-separated Poseidon2 hash.
 */
export async function verifyGrumpkinPoseidonSignature(
  publicKey: Point,
  signature: GrumpkinPoseidonSignature,
  authMessage: Fr,
): Promise<boolean> {
  const sBig = signature.sLo.toBigInt() + signature.sHi.toBigInt() * TWO_POW_128;
  const eBig = signature.eLo.toBigInt() + signature.eHi.toBigInt() * TWO_POW_128;
  const sigS = new GrumpkinScalar(sBig);
  const sigE = new GrumpkinScalar(eBig);

  // R = s*G + e*PK
  const sG = await Grumpkin.mul(Grumpkin.generator, sigS);
  const ePK = await Grumpkin.mul(publicKey, sigE);
  const R = await Grumpkin.add(sG, ePK);

  const ePrime = await poseidon2Hash([SCHNORR_CHALLENGE_DST, R.x, publicKey.x, publicKey.y, authMessage]);
  return ePrime.toBigInt() === eBig;
}
