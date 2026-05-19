/**
 * Self-consistency test for the escape-door tag signer. Signs a message in TS and replays the
 * noir-lang/schnorr v0.4.0 verifier logic (also in TS) to check that the in-circuit
 * `assert_valid_signature` would accept the result.
 */
import { poseidon2Hash } from '@aztec/foundation/crypto/poseidon';
import { Fr } from '@aztec/foundation/curves/bn254';
import { Grumpkin } from '@aztec/foundation/crypto/grumpkin';
import { GrumpkinScalar } from '@aztec/foundation/curves/grumpkin';
import { EthAddress } from '@aztec/foundation/eth-address';

import { computeEscapeDoorAuthMessage, signEscapeDoorAuth } from './escape_door_signature.js';

const SCHNORR_CHALLENGE_DST = Fr.fromString('0x024c76938ed06b8ec1d9094b1013d190baa4011372f0604643bda812a63b832e');
const TWO_POW_128 = 1n << 128n;

describe('signEscapeDoorAuth', () => {
  it('produces a signature that verifies under the noir-lang/schnorr v0.4.0 algorithm', async () => {
    // Deterministic inputs so the same signature can be replayed into the Noir regression test
    // `ts_signature_verifies` in `asserted_token_escape_door/src/main.nr`.
    const sk = GrumpkinScalar.fromString('0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef');
    const pk = await Grumpkin.mul(Grumpkin.generator, sk);
    const uniqueNoteHash = Fr.fromString('0x1234');
    const l1Recipient = EthAddress.fromString(`0x${'a'.repeat(40)}`);

    const sig = await signEscapeDoorAuth(sk, pk, uniqueNoteHash, l1Recipient);
    const authMessage = await computeEscapeDoorAuthMessage(uniqueNoteHash, l1Recipient);

    // Verifier replay: R = s*G + e*PK
    const sBig = sig.sLo.toBigInt() + sig.sHi.toBigInt() * TWO_POW_128;
    const eBig = sig.eLo.toBigInt() + sig.eHi.toBigInt() * TWO_POW_128;
    const sigS = new GrumpkinScalar(sBig);
    const sigE = new GrumpkinScalar(eBig);

    const sG = await Grumpkin.mul(Grumpkin.generator, sigS);
    const ePK = await Grumpkin.mul(pk, sigE);
    const R = await Grumpkin.add(sG, ePK);

    // e' = poseidon2Hash([DST, R.x, PK.x, PK.y, message])
    const ePrime = await poseidon2Hash([SCHNORR_CHALLENGE_DST, R.x, pk.x, pk.y, authMessage]);

    expect(ePrime.toBigInt()).toEqual(eBig);
  });
});
