use crate::sipa_note::SIPANote;
use aztec::protocol::traits::{Deserialize, Serialize};

// Reassemble the `registration` word from the note's two big-endian u128 limbs — the exact 32-byte layout the L1 SIPA
// create2 (SIPAFactory.computeSIPA) consumes as `bytes32 registration`.
fn registration_word(hi: u128, lo: u128) -> [u8; 32] {
    let hi_bytes: [u8; 16] = (hi as Field).to_be_bytes();
    let lo_bytes: [u8; 16] = (lo as Field).to_be_bytes();
    let mut out: [u8; 32] = [0; 32];
    for i in 0..16 {
        out[i] = hi_bytes[i];
        out[16 + i] = lo_bytes[i];
    }
    out
}

// A plain broadcast (`broadcast_sipa`) and a registration broadcast (`broadcast_registration_sipa`) insert this same
// note; only `registration` differs. Pins the 4-field wire format the wallet read side (`get_sipa_notes` ->
// `fetchSipaNotes`) decodes: [shared_secret_salt, resweepable, registration_hi, registration_lo].
#[test]
fn sipa_note_serialized_format() {
    let plain = SIPANote {
        shared_secret_salt: 11,
        resweepable: true,
        registration_hi: 0,
        registration_lo: 0,
    };
    let registration = SIPANote {
        shared_secret_salt: 11,
        resweepable: true,
        registration_hi: 0,
        registration_lo: 22,
    };

    // `registration` is a real, distinguishing part of the note, not dropped by serialization.
    assert(plain != registration);

    assert_eq(plain.serialize(), [11, 1, 0, 0]);
    assert_eq(registration.serialize(), [11, 1, 0, 22]);
    assert_eq(SIPANote::deserialize(registration.serialize()), registration);
}

// `registration` is `keccak256(registrationData)` — a full 256-bit word a single BN254 `Field` (~254 bits) cannot
// hold. The two u128 limbs carry ANY such word losslessly and reconstruct the exact `bytes32` the L1 SIPA create2
// address commits to, so the address the wallet derives from the note equals the on-chain address.
#[test]
fn sipa_note_carries_full_256_bit_registration_word() {
    // 2^256 - 1: the top of keccak256's range, far above the BN254 modulus.
    let max: u128 = 0xffffffffffffffffffffffffffffffff;
    let word: [u8; 32] = [0xff; 32];

    // A single `Field` cannot represent this word: forced into one field it reduces mod p and its bytes change.
    let as_single_field = (max as Field) * 0x100000000000000000000000000000000 + (max as Field);
    let reduced: [u8; 32] = as_single_field.to_be_bytes();
    assert(reduced != word);

    // The note carries both limbs and round-trips them losslessly through serialize/deserialize.
    let note = SIPANote {
        shared_secret_salt: 7,
        resweepable: false,
        registration_hi: max,
        registration_lo: max,
    };
    let restored = SIPANote::deserialize(note.serialize());
    assert_eq(restored.registration_hi, max);
    assert_eq(restored.registration_lo, max);

    // Recombined big-endian, the limbs reproduce the exact 32-byte word L1's create2 hashes.
    assert_eq(registration_word(restored.registration_hi, restored.registration_lo), word);
}
