/**
 * Authorization-signature utilities shared by the escape-door circuits and the TEE. Each escape door requires a
 * second authorization factor: a signature under owner's `tpk_m` over the message and L1 recipient
 */
import { Grumpkin } from '@aztec/foundation/crypto/grumpkin';
import { poseidon2Hash, poseidon2HashWithSeparator } from '@aztec/foundation/crypto/poseidon';
import { Fr } from '@aztec/foundation/curves/bn254';
import { GrumpkinScalar, Point } from '@aztec/foundation/curves/grumpkin';
import type { EthAddress } from '@aztec/foundation/eth-address';

import type { GrumpkinPoseidonSignature } from './types.js';

const TWO_POW_128 = 1n << 128n;

/**
 * Domain-separation tag from `noir-lang/schnorr`.
 */
const SCHNORR_CHALLENGE_DST = Fr.fromString('0x024c76938ed06b8ec1d9094b1013d190baa4011372f0604643bda812a63b832e');

/**
 * Domain separator for the unprocessed-message escape door's authorization signature. Mirrors
 * `DOM_SEP__UNPROCESSED_MESSAGE_AUTH` in `noir-projects/unprocessed_message_escape_door/src/main.nr`.
 */
export const DOM_SEP__UNPROCESSED_MESSAGE_AUTH = 0xf40c5d55;

/**
 * Domain separator for the per-note authorization message that gets signed under `tpk_m`. Mirrors
 * `DOM_SEP__FORCED_EXIT_AUTH` in `noir-projects/frozen_notes_escape_door/src/main.nr`. Distinct
 * from the other escape-door separators so a per-note signature cannot be replayed in a
 * per-deposit refund route (or vice versa).
 */
export const DOM_SEP__FORCED_EXIT_AUTH = 0xf0e1ac72;

/**
 * Domain separator for the per-deposit authorization message that gets signed under `tpk_m`.
 * Mirrors `DOM_SEP__FROZEN_MESSAGE_AUTH` in `noir-projects/frozen_message_escape_door/src/main.nr`.
 * Distinct from the other escape-door separators so a frozen-message signature cannot be replayed
 * in the unprocessed-message or frozen-notes routes.
 */
export const DOM_SEP__FROZEN_MESSAGE_AUTH = 0xf302e55a;

/**
 * Build the unprocessed-message escape door's per-deposit authorization message.
 */
export function computeUnprocessedMessageExitAuthMessage(messageHash: Fr, l1Recipient: EthAddress): Promise<Fr> {
  return poseidon2HashWithSeparator([messageHash, l1Recipient.toField()], DOM_SEP__UNPROCESSED_MESSAGE_AUTH);
}

/**
 * Build the frozen-notes escape door's per-note authorization message. `uniqueNoteHash` is the
 * post-uniquification note hash (equal to `provenNoteHash` for settled notes) and so uniquely
 * identifies the note across all bridges/chains; binding `l1Recipient` prevents an attacker
 * holding the signature from redirecting the refund.
 */
export function computeEscapeDoorAuthMessage(uniqueNoteHash: Fr, l1Recipient: EthAddress): Promise<Fr> {
  return poseidon2HashWithSeparator([uniqueNoteHash, l1Recipient.toField()], DOM_SEP__FORCED_EXIT_AUTH);
}

/**
 * Build the frozen-message escape door's per-deposit authorization message. `messageHash` is the
 * full L1->L2 message hash the circuit recomputes and proves membership for; binding `l1Recipient`
 * prevents an attacker holding the signature from redirecting the refund.
 */
export function computeFrozenMessageExitAuthMessage(messageHash: Fr, l1Recipient: EthAddress): Promise<Fr> {
  return poseidon2HashWithSeparator([messageHash, l1Recipient.toField()], DOM_SEP__FROZEN_MESSAGE_AUTH);
}

/**
 * Verify a Grumpkin-Schnorr-Poseidon2 signature against `authMessage` under `publicKey`.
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
