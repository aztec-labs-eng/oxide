/**
 * Grumpkin-Schnorr-Poseidon2 signer for the refund circuits' second authorization factor. See the
 * "Recovering stuck funds" section of engineering-design-docs/oxide.md for the refund authorization model.
 *
 * This module mirrors the in-circuit challenge construction exactly so that signatures generated here verify there.
 */
import { Grumpkin } from '@aztec/foundation/crypto/grumpkin';
import { poseidon2Hash } from '@aztec/foundation/crypto/poseidon';
import { Fr } from '@aztec/foundation/curves/bn254';
import { GrumpkinScalar, Point } from '@aztec/foundation/curves/grumpkin';
import { EthAddress } from '@aztec/foundation/eth-address';

import {
  computeFrozenDepositRefundAuthMessage,
  computeFrozenNotesRefundAuthMessage,
  computeUnprocessedDepositRefundAuthMessage,
} from '@oxide/oxide-lib/refund_auth.js';
import { GrumpkinPoseidonSignature } from '@oxide/oxide-lib/types.js';

const TWO_POW_128 = 1n << 128n;

/**
 * Domain-separation tag baked into the noir-lang/schnorr v0.4.0 challenge hash. Pinned in the lib
 * as `poseidon2_hash_bytes("schnorr_grumpkin_poseidon2")`; mirror the same constant byte-for-byte
 * here so signatures we produce verify in-circuit.
 */
const SCHNORR_CHALLENGE_DST = Fr.fromString('0x024c76938ed06b8ec1d9094b1013d190baa4011372f0604643bda812a63b832e');

/**
 * Sign a frozen-notes per-note authorization message with the owner's master fallback secret key.
 *
 * @param privateKey - The owner's master fallback secret key (`fbsk_m`).
 * @param publicKey  - The owner's master fallback public key (`fbpk_m`), used in the challenge hash.
 * @param uniqueNoteHash - The note's unique note hash (== `provenNoteHash` for settled notes).
 * @param l1Recipient - The L1 address the refund will pay out to.
 * @param processorTip - The tip the refund will pay the processor.
 */
export async function signFrozenNotesRefundAuth(
  privateKey: GrumpkinScalar,
  publicKey: Point,
  uniqueNoteHash: Fr,
  l1Recipient: EthAddress,
  processorTip: bigint,
): Promise<GrumpkinPoseidonSignature> {
  const authMessage = await computeFrozenNotesRefundAuthMessage(uniqueNoteHash, l1Recipient, processorTip);
  return signGrumpkinSchnorrPoseidon(privateKey, publicKey, authMessage);
}

/**
 * Sign a frozen-deposit per-deposit authorization message with the L2 recipient's master fallback
 * secret key.
 *
 * @param privateKey - The L2 recipient's master fallback secret key (`fbsk_m`).
 * @param publicKey  - The L2 recipient's master fallback public key (`fbpk_m`), used in the challenge hash.
 * @param messageHash - The deposit's L1->L2 message hash (matches what the circuit recomputes).
 * @param l1Recipient - The L1 address the refund will pay out to.
 * @param processorTip - The tip the refund will pay the processor.
 */
export async function signFrozenDepositRefundAuth(
  privateKey: GrumpkinScalar,
  publicKey: Point,
  messageHash: Fr,
  l1Recipient: EthAddress,
  processorTip: bigint,
): Promise<GrumpkinPoseidonSignature> {
  const authMessage = await computeFrozenDepositRefundAuthMessage(messageHash, l1Recipient, processorTip);
  return signGrumpkinSchnorrPoseidon(privateKey, publicKey, authMessage);
}

/**
 * Sign an unprocessed-deposit per-deposit authorization message with the L2 recipient's master
 * fallback secret key.
 *
 * @param privateKey - The L2 recipient's master fallback secret key (`fbsk_m`).
 * @param publicKey  - The L2 recipient's master fallback public key (`fbpk_m`), used in the challenge hash.
 * @param messageHash - The deposit's L1->L2 message hash (matches what the circuit recomputes).
 * @param l1Recipient - The L1 address the refund will pay out to.
 * @param processorTip - The tip the refund will pay the processor.
 */
export async function signUnprocessedDepositRefundAuth(
  privateKey: GrumpkinScalar,
  publicKey: Point,
  messageHash: Fr,
  l1Recipient: EthAddress,
  processorTip: bigint,
): Promise<GrumpkinPoseidonSignature> {
  const authMessage = await computeUnprocessedDepositRefundAuthMessage(messageHash, l1Recipient, processorTip);
  return signGrumpkinSchnorrPoseidon(privateKey, publicKey, authMessage);
}

/**
 * Grumpkin-Schnorr-Poseidon2 signing core. Produces a signature `(s, e)` over `authMessage` under
 * `privateKey`, matching the noir-lang/schnorr v0.4.0 verifier. Callers should build their own
 * `authMessage` via a domain-separated Poseidon2 hash so that signatures from different flows are
 * not cross-compatible.
 *
 * Challenge construction (mirrors noir-lang/schnorr v0.4.0):
 *   auth_message = poseidon2_hash_with_separator([...], DOM_SEP__<flow>)
 *   R = k * G                                  (k random, nonzero)
 *   e = poseidon2_hash([SCHNORR_CHALLENGE_DST, R.x, PK.x, PK.y, auth_message])
 *   s = k - e * sk   (mod grumpkin scalar order)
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
