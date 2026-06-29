/**
 * Authorization-signature utilities shared by the refund circuits hint builders and the TEE. See the
 * "Recovering stuck funds" section of engineering-design-docs/oxide.md for the refund authorization model.
 */
import { Grumpkin } from '@aztec/foundation/crypto/grumpkin';
import { poseidon2Hash, poseidon2HashWithSeparator } from '@aztec/foundation/crypto/poseidon';
import { Fr } from '@aztec/foundation/curves/bn254';
import { GrumpkinScalar, Point } from '@aztec/foundation/curves/grumpkin';
import type { EthAddress } from '@aztec/foundation/eth-address';

import {
  DOM_SEP__FROZEN_DEPOSIT_AUTH,
  DOM_SEP__FROZEN_NOTES_AUTH,
  DOM_SEP__UNPROCESSED_DEPOSIT_AUTH,
} from './oxide_constants.gen.js';
import type { GrumpkinPoseidonSignature } from './types.js';

const TWO_POW_128 = 1n << 128n;

/**
 * Domain-separation tag from `noir-lang/schnorr`.
 */
const SCHNORR_CHALLENGE_DST = Fr.fromString('0x024c76938ed06b8ec1d9094b1013d190baa4011372f0604643bda812a63b832e');

export function computeUnprocessedDepositRefundAuthMessage(
  messageHash: Fr,
  l1Recipient: EthAddress,
  processorTip: bigint,
): Promise<Fr> {
  return poseidon2HashWithSeparator(
    [messageHash, l1Recipient.toField(), new Fr(processorTip)],
    DOM_SEP__UNPROCESSED_DEPOSIT_AUTH,
  );
}

export function computeFrozenNotesRefundAuthMessage(
  uniqueNoteHash: Fr,
  l1Recipient: EthAddress,
  processorTip: bigint,
): Promise<Fr> {
  return poseidon2HashWithSeparator(
    [uniqueNoteHash, l1Recipient.toField(), new Fr(processorTip)],
    DOM_SEP__FROZEN_NOTES_AUTH,
  );
}

export function computeFrozenDepositRefundAuthMessage(
  messageHash: Fr,
  l1Recipient: EthAddress,
  processorTip: bigint,
): Promise<Fr> {
  return poseidon2HashWithSeparator(
    [messageHash, l1Recipient.toField(), new Fr(processorTip)],
    DOM_SEP__FROZEN_DEPOSIT_AUTH,
  );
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
