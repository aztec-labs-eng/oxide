/**
 * Grumpkin-Schnorr-Poseidon2 signer for the escape-door circuits' second authorization factor.
 *
 * All three escape-door Noir circuits require, alongside their main witness, a signature under the
 * relevant address's master tagging public key (`tpk_m`) over a digest binding the asset being
 * escaped and the L1 recipient:
 *
 *   - `frozen_notes_escape_door/src/main.nr` signs `[unique_note_hash, l1Recipient]` under each
 *     note owner's `tpk_m`, with separator `DOM_SEP__FORCED_EXIT_AUTH`.
 *   - `frozen_message_escape_door/src/main.nr` signs `[messageHash, l1Recipient]` under the deposit
 *     recipient's `tpk_m`, with separator `DOM_SEP__FROZEN_MESSAGE_AUTH`.
 *   - `unprocessed_message_escape_door/src/main.nr` signs `[messageHash, l1Recipient]` under the
 *     deposit recipient's `tpk_m`, with separator `DOM_SEP__UNPROCESSED_MESSAGE_AUTH`.
 *
 * This module mirrors the in-circuit challenge construction exactly so that signatures generated
 * here verify under `noir-lang/schnorr` v0.4.0's `assert_valid_signature`.
 *
 * Challenge construction (mirrors noir-lang/schnorr v0.4.0):
 *   auth_message = poseidon2_hash_with_separator([...], DOM_SEP__<flow>)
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

import { GrumpkinPoseidonSignature } from '@oxide/oxide-lib/types.js';

const TWO_POW_128 = 1n << 128n;

/**
 * Domain separator for the per-note authorization message that gets signed under `tpk_m`. Must
 * stay in lockstep with `DOM_SEP__FORCED_EXIT_AUTH` in
 * `noir-projects/frozen_notes_escape_door/src/main.nr`.
 */
export const DOM_SEP__FORCED_EXIT_AUTH = 0xf0e1ac72;

/**
 * Domain separator for the per-deposit authorization message that gets signed under `tpk_m`. Must
 * stay in lockstep with `DOM_SEP__FROZEN_MESSAGE_AUTH` in
 * `noir-projects/frozen_message_escape_door/src/main.nr`. Distinct from `DOM_SEP__FORCED_EXIT_AUTH`
 * so that a signature minted for one escape route cannot be replayed in the other.
 */
export const DOM_SEP__FROZEN_MESSAGE_AUTH = 0xf302e55a;

/**
 * Domain separator for the per-deposit authorization message that gets signed under `tpk_m` for the
 * unprocessed-message escape door. Must stay in lockstep with `DOM_SEP__UNPROCESSED_MESSAGE_AUTH` in
 * `noir-projects/unprocessed_message_escape_door/src/main.nr`. Distinct from
 * `DOM_SEP__FORCED_EXIT_AUTH` and `DOM_SEP__FROZEN_MESSAGE_AUTH` so that a signature minted for one
 * escape route cannot be replayed in another.
 */
export const DOM_SEP__UNPROCESSED_MESSAGE_AUTH = 0xf40c5d55;

/**
 * Domain-separation tag baked into the noir-lang/schnorr v0.4.0 challenge hash. Pinned in the lib
 * as `poseidon2_hash_bytes("schnorr_grumpkin_poseidon2")`; mirror the same constant byte-for-byte
 * here so signatures we produce verify in-circuit.
 */
const SCHNORR_CHALLENGE_DST = Fr.fromString('0x024c76938ed06b8ec1d9094b1013d190baa4011372f0604643bda812a63b832e');

/**
 * Build the per-note authorization message the frozen-notes escape-door circuit signs over.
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
 * Build the per-deposit authorization message the frozen-message escape-door circuit signs over.
 *
 * `messageHash` is the full L1->L2 message hash that the circuit recomputes and proves membership
 * for; it uniquely identifies this deposit across all bridges/chains. Binding `l1Recipient` prevents
 * an attacker holding the signature from redirecting the refund.
 */
export function computeFrozenMessageExitAuthMessage(messageHash: Fr, l1Recipient: EthAddress): Promise<Fr> {
  return poseidon2HashWithSeparator([messageHash, l1Recipient.toField()], DOM_SEP__FROZEN_MESSAGE_AUTH);
}

/**
 * Build the per-deposit authorization message the unprocessed-message escape-door circuit signs over.
 *
 * `messageHash` is the full L1->L2 message hash that the circuit recomputes from
 * `(l1Portal, l2Recipient, amount, sharedSecret, messageLeafIndex)` and asserts against the public
 * input; it uniquely identifies this deposit across all bridges/chains. Binding `l1Recipient`
 * prevents an attacker holding the signature from redirecting the refund.
 */
export function computeUnprocessedMessageExitAuthMessage(messageHash: Fr, l1Recipient: EthAddress): Promise<Fr> {
  return poseidon2HashWithSeparator([messageHash, l1Recipient.toField()], DOM_SEP__UNPROCESSED_MESSAGE_AUTH);
}

/**
 * Sign a frozen-notes per-note authorization message with the owner's master tagging secret key.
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
): Promise<GrumpkinPoseidonSignature> {
  const authMessage = await computeEscapeDoorAuthMessage(uniqueNoteHash, l1Recipient);
  return signGrumpkinSchnorrPoseidon(privateKey, publicKey, authMessage);
}

/**
 * Sign a frozen-message per-deposit authorization message with the L2 recipient's master tagging
 * secret key.
 *
 * @param privateKey - The L2 recipient's master tagging secret key (`tsk_m`).
 * @param publicKey  - The L2 recipient's master tagging public key (`tpk_m`), used in the challenge hash.
 * @param messageHash - The deposit's L1->L2 message hash (matches what the circuit recomputes).
 * @param l1Recipient - The L1 address the refund will pay out to.
 */
export async function signFrozenMessageExitAuth(
  privateKey: GrumpkinScalar,
  publicKey: Point,
  messageHash: Fr,
  l1Recipient: EthAddress,
): Promise<GrumpkinPoseidonSignature> {
  const authMessage = await computeFrozenMessageExitAuthMessage(messageHash, l1Recipient);
  return signGrumpkinSchnorrPoseidon(privateKey, publicKey, authMessage);
}

/**
 * Sign an unprocessed-message per-deposit authorization message with the L2 recipient's master
 * tagging secret key.
 *
 * @param privateKey - The L2 recipient's master tagging secret key (`tsk_m`).
 * @param publicKey  - The L2 recipient's master tagging public key (`tpk_m`), used in the challenge hash.
 * @param messageHash - The deposit's L1->L2 message hash (matches what the circuit recomputes).
 * @param l1Recipient - The L1 address the refund will pay out to.
 */
export async function signUnprocessedMessageExitAuth(
  privateKey: GrumpkinScalar,
  publicKey: Point,
  messageHash: Fr,
  l1Recipient: EthAddress,
): Promise<GrumpkinPoseidonSignature> {
  const authMessage = await computeUnprocessedMessageExitAuthMessage(messageHash, l1Recipient);
  return signGrumpkinSchnorrPoseidon(privateKey, publicKey, authMessage);
}

/**
 * Grumpkin-Schnorr-Poseidon2 signing core. Produces a signature `(s, e)` over `authMessage` under
 * `privateKey`, matching the noir-lang/schnorr v0.4.0 verifier. Callers should build their own
 * `authMessage` via a domain-separated Poseidon2 hash so that signatures from different flows are
 * not cross-compatible.
 */
async function signGrumpkinSchnorrPoseidon(
  privateKey: GrumpkinScalar,
  publicKey: Point,
  authMessage: Fr,
): Promise<GrumpkinPoseidonSignature> {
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
