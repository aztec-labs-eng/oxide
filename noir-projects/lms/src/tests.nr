use crate::{compute_root, PUBLIC_KEY_LENGTH, SIGNATURE_LENGTH, test_vectors::{self, Vector}, verify};

unconstrained fn flip_signature_byte(vector: Vector, index: u32) -> [u8; SIGNATURE_LENGTH] {
    let mut signature = vector.signature;
    signature[index] ^= 1;
    signature
}

unconstrained fn flip_key_byte(vector: Vector, index: u32) -> [u8; PUBLIC_KEY_LENGTH] {
    let mut key = vector.public_key;
    key[index] ^= 1;
    key
}

#[test]
unconstrained fn accepts_every_vector() {
    let vectors = test_vectors::all();
    for i in 0..vectors.len() {
        let v = vectors[i];
        assert(verify(v.public_key, v.message, v.signature));
    }
}

#[test]
unconstrained fn gives_the_rfc_root() {
    let v = test_vectors::rfc9858_a4();
    let mut identifier: [u8; 16] = [0; 16];
    for i in 0..16 {
        identifier[i] = v.public_key[8 + i];
    }
    let root = compute_root(identifier, v.message, v.signature).unwrap();
    for i in 0..24 {
        assert_eq(root[i], v.public_key[24 + i]);
    }
}

#[test]
unconstrained fn rejects_a_changed_message() {
    let v = test_vectors::random_6();
    let mut message = v.message;
    message.set(0, message.get(0) ^ 1);
    assert(!verify(v.public_key, message, v.signature));
    let mut longer = v.message;
    longer.push(0);
    assert(!verify(v.public_key, longer, v.signature));
}

#[test]
unconstrained fn rejects_a_changed_signature_region() {
    let v = test_vectors::rfc9858_a4();
    // C, the first and the last chain value, and the first and the last path node.
    let offsets = [8, 31, 32, 1255, 1260, 1739];
    for i in 0..offsets.len() {
        assert(!verify(v.public_key, v.message, flip_signature_byte(v, offsets[i])));
    }
}

#[test]
unconstrained fn rejects_a_changed_identifier_or_root() {
    let v = test_vectors::rfc9858_a4();
    assert(!verify(flip_key_byte(v, 8), v.message, v.signature));
    assert(!verify(flip_key_byte(v, 47), v.message, v.signature));
}

#[test]
unconstrained fn rejects_wrong_types_and_leaf_index() {
    let v = test_vectors::rfc9858_a4();
    // Key types, signature LM-OTS type, signature LMS type, and a leaf index of 2^20 or more.
    assert(!verify(flip_key_byte(v, 3), v.message, v.signature));
    assert(!verify(flip_key_byte(v, 7), v.message, v.signature));
    assert(!verify(v.public_key, v.message, flip_signature_byte(v, 7)));
    assert(!verify(v.public_key, v.message, flip_signature_byte(v, 1259)));
    let mut signature = v.signature;
    signature[1] = 0x10;
    assert(!verify(v.public_key, v.message, signature));
}

#[test]
unconstrained fn rejects_another_signers_signature() {
    let a = test_vectors::random_3();
    let b = test_vectors::random_8();
    assert(!verify(a.public_key, b.message, b.signature));
}
