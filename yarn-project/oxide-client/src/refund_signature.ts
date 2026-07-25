/**
 * Grumpkin-Schnorr-Poseidon2 signer for the refund circuits' second authorization factor. See the
 * "Recovering stuck funds" section of engineering-design-docs/oxide.md for the refund authorization model.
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
 * Authorize refunding one frozen note, under the note owner's master tagging key pair (`tsk_m`, `tpk_m`).
 * `uniqueNoteHash` equals the note's `provenNoteHash` for settled notes.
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

/** Authorize refunding one frozen deposit, under the L2 recipient's master tagging key pair (`tsk_m`, `tpk_m`). */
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

/** Authorize refunding one unprocessed deposit, under the L2 recipient's master tagging key pair (`tsk_m`, `tpk_m`). */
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
 * Grumpkin-Schnorr-Poseidon2 signing core. Produces a signature `(s, e)` over `authMessage` under `privateKey`,
 * matching the noir-lang/schnorr v0.4.0 verifier. Callers build `authMessage` under a per-flow domain separator so
 * signatures do not carry across flows.
 */
async function signGrumpkinSchnorrPoseidon(
  privateKey: GrumpkinScalar,
  publicKey: Point,
  authMessage: Fr,
): Promise<GrumpkinPoseidonSignature> {
  let k = GrumpkinScalar.random();
  while (k.isZero()) {
    k = GrumpkinScalar.random();
  }

  const R = await Grumpkin.mul(Grumpkin.generator, k);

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
