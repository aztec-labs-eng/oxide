/**
 * Grumpkin-Schnorr-Poseidon2 signer for the escape-door circuit's second authorization factor.
 *
 * The escape-door Noir circuit (frozen_notes_escape_door/src/main.nr) requires, per active note,
 * a signature under the note owner's master tagging public key (`tpk_m`) over a digest binding the
 * specific note and the L1 recipient. This module mirrors the in-circuit challenge construction
 * exactly so that signatures generated here verify under `noir-lang/schnorr` v0.4.0's
 * `assert_valid_signature`.
 *
 * Challenge construction (mirrors noir-lang/schnorr v0.4.0):
 *   auth_message = poseidon2_hash_with_separator([uniqueNoteHash, l1Recipient], DOM_SEP__FORCED_EXIT_AUTH)
 *   R = k * G                                  (k random, nonzero)
 *   e = poseidon2_hash([SCHNORR_CHALLENGE_DST, R.x, PK.x, PK.y, auth_message])
 *   s = k - e * sk   (mod grumpkin scalar order)
 *
 * WARNING: do NOT swap this for `yarn-project/tee/src/grumpkin_schnorr.ts` — that signer targets a
 * different scheme (separator-based hash, no DST, multi-Field message) used by the asserted_token_contract.
 */
import { Grumpkin } from '@aztec/foundation/crypto/grumpkin';
import { poseidon2Hash, poseidon2HashWithSeparator } from '@aztec/foundation/crypto/poseidon';
import { Fr } from '@aztec/foundation/curves/bn254';
import { GrumpkinScalar, Point } from '@aztec/foundation/curves/grumpkin';
import { EthAddress } from '@aztec/foundation/eth-address';

import type { EscapeDoorSignature } from '@oxide/escape-door-proof/frozen_notes_escape_door/types.js';

export type { EscapeDoorSignature };

const TWO_POW_128 = 1n << 128n;

/**
 * Domain separator for the per-note authorization message that gets signed under `tpk_m`. Must
 * stay in lockstep with `DOM_SEP__FORCED_EXIT_AUTH` in
 * `noir-projects/frozen_notes_escape_door/src/main.nr`.
 */
export const DOM_SEP__FORCED_EXIT_AUTH = 0xf0e1ac72;

/**
 * Domain-separation tag baked into the noir-lang/schnorr v0.4.0 challenge hash. Pinned in the lib
 * as `poseidon2_hash_bytes("schnorr_grumpkin_poseidon2")`; mirror the same constant byte-for-byte
 * here so signatures we produce verify in-circuit.
 */
const SCHNORR_CHALLENGE_DST = Fr.fromString('0x024c76938ed06b8ec1d9094b1013d190baa4011372f0604643bda812a63b832e');

/**
 * Build the per-note authorization message the escape-door circuit signs over.
 *
 * `uniqueNoteHash` already bakes in (amount, owner, randomness, storage slot, note_nonce,
 * contract_address) via siloing + uniquification, so it uniquely identifies the note across all
 * bridges/chains. Binding `l1Recipient` prevents an attacker holding the signature from redirecting
 * funds.
 */
export function computeEscapeDoorAuthMessage(uniqueNoteHash: Fr, l1Recipient: EthAddress): Promise<Fr> {
  return poseidon2HashWithSeparator([uniqueNoteHash, l1Recipient.toField()], DOM_SEP__FORCED_EXIT_AUTH);
}

/**
 * Sign an escape-door per-note authorization message with the owner's master tagging secret key.
 *
 * @param privateKey - The owner's master tagging secret key (`tsk_m`).
 * @param publicKey  - The owner's master tagging public key (`tpk_m`), used in the challenge hash.
 * @param uniqueNoteHash - The note's unique note hash (== `provenNoteHash` for settled notes).
 * @param l1Recipient - The L1 address the escape will pay out to.
 */
export async function signEscapeDoorAuth(
  privateKey: GrumpkinScalar,
  publicKey: Point,
  uniqueNoteHash: Fr,
  l1Recipient: EthAddress,
): Promise<EscapeDoorSignature> {
  const authMessage = await computeEscapeDoorAuthMessage(uniqueNoteHash, l1Recipient);

  // k = random nonzero nonce
  let k = GrumpkinScalar.random();
  while (k.isZero()) {
    k = GrumpkinScalar.random();
  }

  // R = k * G
  const R = await Grumpkin.mul(Grumpkin.generator, k);

  // e = poseidon2_hash([SCHNORR_CHALLENGE_DST, R.x, PK.x, PK.y, authMessage])
  const e = await poseidon2Hash([SCHNORR_CHALLENGE_DST, R.x, publicKey.x, publicKey.y, authMessage]);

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
