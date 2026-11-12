//! One occupied note with fallback authorization. This checks frozen state, not historical creation evidence.
//! The encodings match the existing refund and the prior frozenstate fixtures. No production modules are changed.

use std::embedded_curve_ops::{EmbeddedCurvePoint, EmbeddedCurveScalar, fixed_base_scalar_mul, multi_scalar_mul};

pub struct Note {
    pub amount: u128,
    pub randomness: Field,
    pub nonce: Field,
    pub index: Field,
    pub path: [Field; 42],
    pub low_nullifier: Field,
    pub next_nullifier: Field,
    pub next_index: Field,
    pub low_index: Field,
    pub low_path: [Field; 42],
}

pub fn hash<let N: u32>(inputs: [Field; N]) -> Field {
    let mut state = [0, 0, 0, (N as Field) * 18446744073709551616];
    for i in 0..N {
        if (i > 0) & (i % 3 == 0) {
            state = std::hash::poseidon2_permutation(state, 4);
        }
        state[i % 3] += inputs[i];
    }
    std::hash::poseidon2_permutation(state, 4)[0]
}

pub fn separated<let N: u32>(separator: Field, inputs: [Field; N]) -> Field {
    let mut all = [0; N + 1];
    all[0] = separator;
    for i in 0..N { all[i + 1] = inputs[i]; }
    hash(all)
}

pub fn root<let N: u32>(leaf: Field, index: Field, path: [Field; N], separator: Field) -> Field {
    let bits: [u1; N] = index.to_le_bits();
    let mut current = leaf;
    for i in 0..N {
        current = if bits[i] == 1 {
            separated(separator, [path[i], current])
        } else {
            separated(separator, [current, path[i]])
        };
    }
    current
}

fn public_key_hash(point: EmbeddedCurvePoint) -> Field {
    separated(3452068255, [point.x, point.y])
}

fn less(a: Field, b: Field) -> bool {
    let a_bits: [u1; 254] = a.to_le_bits();
    let b_bits: [u1; 254] = b.to_le_bits();
    let mut result = false;
    for i in 0..254 {
        if a_bits[i] != b_bits[i] { result = a_bits[i] == 0; }
    }
    result
}

pub fn check_state(
    claim: [Field; 28],
    tip: [Field; 23],
    tip_path: [Field; 30],
    owner: Field,
    key_hashes: [Field; 5],
    ivpk: EmbeddedCurvePoint,
    instance: [Field; 4],
    nhk: EmbeddedCurveScalar,
    fallback_key: EmbeddedCurvePoint,
    sig_s: EmbeddedCurveScalar,
    sig_e: EmbeddedCurveScalar,
    note: Note,
) {
    claim[2].assert_max_bit_size::<160>();
    claim[6].assert_max_bit_size::<160>();
    assert(claim[6] != 0);
    assert(note.amount != 0);
    assert_eq(claim[5], note.amount as Field);
    assert_eq(tip[12], claim[0]);
    assert_eq(tip[13], claim[1]);
    assert_eq(root(separated(4195546849, tip), tip[14], tip_path, 2982624097), claim[4]);
    assert_eq(root(0, tip[14], tip_path, 2982624097), tip[0]);

    assert_eq(public_key_hash(fixed_base_scalar_mul(nhk)), key_hashes[0]);
    let app_key = separated(242137788, [nhk.hi, nhk.lo, claim[3]]);
    let inner = separated(116501019, [note.amount as Field, owner, 1, note.randomness]);
    let siloed = separated(3361878420, [claim[3], inner]);
    let unique = separated(226850429, [note.nonce, siloed]);
    let nullifier = separated(57496191, [claim[3], separated(50789342, [unique, app_key])]);
    assert_eq(claim[8], nullifier);
    assert(nullifier != 0);
    for i in 9..28 { assert_eq(claim[i], 0); }
    assert_eq(root(unique, note.index, note.path, 2982624097), tip[4]);
    assert(note.low_nullifier != 0);
    assert(less(note.low_nullifier, nullifier));
    assert((note.next_index == 0) | less(nullifier, note.next_nullifier));
    let low = hash([note.low_nullifier, note.next_nullifier, note.next_index]);
    assert_eq(root(low, note.low_index, note.low_path, 1157584160), tip[6]);

    let commitment = separated(0xcb0148835b74336b0c10105d9338af5e7208721ff5acac9b547dc7087f90d3, [claim[6], claim[7]]);
    assert_eq(public_key_hash(fallback_key), key_hashes[4]);
    assert(!fallback_key.is_infinite);
    assert((sig_s.lo != 0) | (sig_s.hi != 0));
    assert((sig_e.lo != 0) | (sig_e.hi != 0));
    let r = multi_scalar_mul([EmbeddedCurvePoint::generator(), fallback_key], [sig_s, sig_e]);
    assert(!r.is_infinite);
    let challenge = hash([0x024c76938ed06b8ec1d9094b1013d190baa4011372f0604643bda812a63b832e, r.x, fallback_key.x, fallback_key.y, commitment]);
    let expected_e = EmbeddedCurveScalar::from_field(challenge);
    assert_eq(sig_e.lo, expected_e.lo);
    assert_eq(sig_e.hi, expected_e.hi);

    let salted = separated(2763052992, [instance[1], instance[2], instance[3], 0]);
    let partial = separated(2103633018, [instance[0], salted]);
    let keys_hash = separated(777457226, [key_hashes[0], public_key_hash(ivpk), key_hashes[1], key_hashes[2], key_hashes[3], key_hashes[4]]);
    let preaddress = separated(993442748, [keys_hash, partial]);
    assert(!ivpk.is_infinite);
    assert_eq(ivpk.y * ivpk.y, ivpk.x * ivpk.x * ivpk.x - 17);
    let address = multi_scalar_mul([EmbeddedCurvePoint::generator(), ivpk], [EmbeddedCurveScalar::from_field(preaddress), EmbeddedCurveScalar::from_field(1)]);
    assert_eq(owner, address.x);
}
