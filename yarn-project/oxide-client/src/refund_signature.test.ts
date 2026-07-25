/**
 * Self-consistency tests for the refund tag signers. Sign a message in TS and replay the
 * noir-lang/schnorr v0.4.0 verifier logic (also in TS) to check that the in-circuit
 * `assert_valid_signature` would accept the result.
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
import type { GrumpkinPoseidonSignature } from '@oxide/oxide-lib/types.js';

import {
  signFrozenDepositRefundAuth,
  signFrozenNotesRefundAuth,
  signUnprocessedDepositRefundAuth,
} from './refund_signature.js';

const SCHNORR_CHALLENGE_DST = Fr.fromString('0x024c76938ed06b8ec1d9094b1013d190baa4011372f0604643bda812a63b832e');
const TWO_POW_128 = 1n << 128n;

async function verifyNoirSchnorr(pk: Point, sig: GrumpkinPoseidonSignature, authMessage: Fr): Promise<bigint> {
  // Verifier replay: R = s*G + e*PK; e' = poseidon2([DST, R.x, PK.x, PK.y, message]); expect e' == e.
  const sBig = sig.sLo.toBigInt() + sig.sHi.toBigInt() * TWO_POW_128;
  const eBig = sig.eLo.toBigInt() + sig.eHi.toBigInt() * TWO_POW_128;
  const sigS = new GrumpkinScalar(sBig);
  const sigE = new GrumpkinScalar(eBig);

  const sG = await Grumpkin.mul(Grumpkin.generator, sigS);
  const ePK = await Grumpkin.mul(pk, sigE);
  const R = await Grumpkin.add(sG, ePK);

  const ePrime = await poseidon2Hash([SCHNORR_CHALLENGE_DST, R.x, pk.x, pk.y, authMessage]);
  expect(ePrime.toBigInt()).toEqual(eBig);
  return eBig;
}

describe('signFrozenNotesRefundAuth', () => {
  it('produces a signature that verifies under the noir-lang/schnorr v0.4.0 algorithm', async () => {
    // Deterministic inputs so the same signature can be replayed into the Noir regression test
    // `ts_signature_verifies` in `frozen_notes_refund/src/tests.nr`.
    const sk = GrumpkinScalar.fromString('0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef');
    const pk = await Grumpkin.mul(Grumpkin.generator, sk);
    const uniqueNoteHash = Fr.fromString('0x1234');
    const l1Recipient = EthAddress.fromString(`0x${'a'.repeat(40)}`);
    const processorTip = 7n;

    const sig = await signFrozenNotesRefundAuth(sk, pk, uniqueNoteHash, l1Recipient, processorTip);
    const authMessage = await computeFrozenNotesRefundAuthMessage(uniqueNoteHash, l1Recipient, processorTip);
    await verifyNoirSchnorr(pk, sig, authMessage);
  });

  it('binds processor_tip: a signature for one tip does not verify against another tip', async () => {
    const sk = GrumpkinScalar.fromString('0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef');
    const pk = await Grumpkin.mul(Grumpkin.generator, sk);
    const uniqueNoteHash = Fr.fromString('0x1234');
    const l1Recipient = EthAddress.fromString(`0x${'a'.repeat(40)}`);

    const sig = await signFrozenNotesRefundAuth(sk, pk, uniqueNoteHash, l1Recipient, 7n);
    const inflatedMsg = await computeFrozenNotesRefundAuthMessage(uniqueNoteHash, l1Recipient, 999n);
    await expect(verifyNoirSchnorr(pk, sig, inflatedMsg)).rejects.toThrow();
  });
});

describe('signFrozenDepositRefundAuth', () => {
  it('produces a signature that verifies under the noir-lang/schnorr v0.4.0 algorithm', async () => {
    // Deterministic inputs so the same signature can be replayed into the Noir regression test
    // `ts_signature_verifies` in `frozen_deposit_refund/src/tests.nr`.
    const sk = GrumpkinScalar.fromString('0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef');
    const pk = await Grumpkin.mul(Grumpkin.generator, sk);
    const messageHash = Fr.fromString('0x2345');
    const l1Recipient = EthAddress.fromString(`0x${'b'.repeat(40)}`);
    const processorTip = 11n;

    const sig = await signFrozenDepositRefundAuth(sk, pk, messageHash, l1Recipient, processorTip);
    const authMessage = await computeFrozenDepositRefundAuthMessage(messageHash, l1Recipient, processorTip);
    await verifyNoirSchnorr(pk, sig, authMessage);
  });

  it('uses a domain separator distinct from the frozen-notes flow', async () => {
    // A signature minted with the frozen-deposit DST must NOT verify when the verifier rebuilds
    // the auth message with the frozen-notes DST (and vice versa). Otherwise an attacker could
    // replay a per-note signature in the frozen-deposit route or vice versa.
    const hash = Fr.fromString('0x42');
    const l1Recipient = EthAddress.fromString(`0x${'c'.repeat(40)}`);

    const frozenDepositMsg = await computeFrozenDepositRefundAuthMessage(hash, l1Recipient, 0n);
    const frozenNotesMsg = await computeFrozenNotesRefundAuthMessage(hash, l1Recipient, 0n);
    expect(frozenDepositMsg.toBigInt()).not.toEqual(frozenNotesMsg.toBigInt());
  });
});

describe('signUnprocessedDepositRefundAuth', () => {
  it('produces a signature that verifies under the noir-lang/schnorr v0.4.0 algorithm', async () => {
    // Deterministic inputs so the same signature can be replayed into the Noir regression test
    // `ts_signature_verifies` in `unprocessed_deposit_refund/src/tests.nr`.
    const sk = GrumpkinScalar.fromString('0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef');
    const pk = await Grumpkin.mul(Grumpkin.generator, sk);
    const messageHash = Fr.fromString('0x3456');
    const l1Recipient = EthAddress.fromString(`0x${'d'.repeat(40)}`);
    const processorTip = 13n;

    const sig = await signUnprocessedDepositRefundAuth(sk, pk, messageHash, l1Recipient, processorTip);
    const authMessage = await computeUnprocessedDepositRefundAuthMessage(messageHash, l1Recipient, processorTip);
    await verifyNoirSchnorr(pk, sig, authMessage);
  });

  it('uses a domain separator distinct from the other refund flows', async () => {
    // The unprocessed-deposit DST must not match either of the other two routes, otherwise an
    // attacker could replay a signature minted for one route in another.
    const hash = Fr.fromString('0x42');
    const l1Recipient = EthAddress.fromString(`0x${'e'.repeat(40)}`);

    const unprocessedMsg = await computeUnprocessedDepositRefundAuthMessage(hash, l1Recipient, 0n);
    const frozenDepositMsg = await computeFrozenDepositRefundAuthMessage(hash, l1Recipient, 0n);
    const frozenNotesMsg = await computeFrozenNotesRefundAuthMessage(hash, l1Recipient, 0n);
    expect(unprocessedMsg.toBigInt()).not.toEqual(frozenDepositMsg.toBigInt());
    expect(unprocessedMsg.toBigInt()).not.toEqual(frozenNotesMsg.toBigInt());
  });
});
