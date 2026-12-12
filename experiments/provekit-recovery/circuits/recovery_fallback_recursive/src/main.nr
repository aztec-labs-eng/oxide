//! Experimental one-note fallback recovery, including historical creation evidence.
mod state;
use state::{Note, hash, separated, root};
use std::embedded_curve_ops::{EmbeddedCurvePoint, EmbeddedCurveScalar};
use bignum::{BigNum, Secp256k1_Fq, Secp256k1_Fr};
use bigcurve::curves::secp256k1::Secp256k1;
use noir_ecdsa::ecdsa::verify_ecdsa;

global REGISTRY: Field = 7;

struct Evidence {
    header: [Field; 23], header_index: Field, header_path: [Field; 30], is_tip: bool,
    tx_index: Field, tx_depth: u32, tx_path: [Field; 13], marker: Field, tx_hash: Field,
    fee: Field, public_data_hash: Field, public_logs_hash: Field, class_log_hash: Field,
    note_hashes: [Field; 64], nullifiers: [Field; 64], messages: [Field; 8],
    log_lengths: [u32; 64], logs: [[Field; 16]; 64], packed_logs: [Field; 1088],
    tee_notes: [Field; 64], required_nullifiers: [Field; 64], withdrawals: [Field; 8],
    n_tee: u32, n_required: u32, n_withdrawals: u32,
    signature_r: [u8; 32], signature_s: [u8; 32],
    registration_index: Field, registration_path: [Field; 36],
    anchor_index: Field, anchor_path: [Field; 30],
}

fn category<let N: u32>(values: [Field; N], length: u32) -> Field {
    assert(length <= N);
    let mut input = [0; N + 1];
    input[0] = 1030022731;
    for i in 0..N {
        if i >= length { assert_eq(values[i], 0); }
        input[i + 1] = values[i];
    }
    let mut sponge = [0, 0, 0, ((length + 1) as Field) * 18446744073709551616];
    for i in 0..N + 1 {
        if i <= length {
            if (i > 0) & (i % 3 == 0) { sponge = std::hash::poseidon2_permutation(sponge, 4); }
            sponge[i % 3] += input[i];
        }
    }
    let result = std::hash::poseidon2_permutation(sponge, 4)[0];
    if length == 0 { 0 } else { result }
}

fn variable_root(leaf: Field, index: Field, path: [Field; 13], depth: u32) -> Field {
    assert(depth <= 13);
    let bits: [u1; 13] = index.to_le_bits();
    let mut current = leaf;
    for i in 0..13 {
        if i < depth {
            current = if bits[i] == 1 { separated(2908237871, [path[i], current]) }
                else { separated(2908237871, [current, path[i]]) };
        } else { assert_eq(bits[i], 0); assert_eq(path[i], 0); }
    }
    current
}

fn marker_part(bits: [u1; 216], start: u32, count: u32) -> u32 {
    let mut value = 0;
    for i in 0..32 {
        if i < count { value += (bits[start + i] as u32) << i; }
    }
    value
}

fn truncated_sha<let N: u32>(bytes: [u8; N]) -> Field {
    let digest = sha256::digest(bytes);
    let mut result = 0;
    for i in 0..31 { result = result * 256 + digest[i] as Field; }
    result
}

fn creation(claim: [Field; 28], tip: [Field; 23], owner: Field, note: Note, e: Evidence) {
    let siloed = separated(3361878420, [claim[3], separated(116501019, [note.amount as Field, owner, 1, note.randomness])]);
    let unique = separated(226850429, [note.nonce, siloed]);
    let tip_hash = separated(4195546849, tip);
    let header_hash = separated(4195546849, e.header);
    if e.is_tip { assert_eq(header_hash, tip_hash); }
    else { assert_eq(root(header_hash, e.header_index, e.header_path, 2982624097), tip[0]); }
    let bits: [u1; 216] = e.marker.to_le_bits();
    let n_log_fields = marker_part(bits, 88, 16);
    let n_logs = marker_part(bits, 104, 16);
    let n_messages = marker_part(bits, 136, 16);
    let n_nullifiers = marker_part(bits, 152, 16);
    let n_notes = marker_part(bits, 168, 16);
    assert_eq(marker_part(bits, 184, 32), 2624615704);
    assert((n_notes <= 64) & (n_nullifiers <= 64) & (n_messages <= 8) & (n_logs <= 64));
    assert(n_nullifiers > 0);
    let mut matches = 0;
    for i in 0..64 {
        let nonce = separated(1721808740, [e.nullifiers[0], i as Field]);
        let derived = separated(226850429, [nonce, siloed]);
        if (i < n_notes) & (derived == e.note_hashes[i]) {
            matches += 1;
            assert_eq(unique, derived);
        }
    }
    assert_eq(matches, 1);

    let tags = [0x2da4ca97167f5608c57375964bf40672ce4a4a58c62e4e8461f793a0d5dac8,
        0x667403ca7edbfc2d64ef42f479e5261538d9d0a395d546fd1f6d7f7d1ed6b7,
        0xcb3d7f234efeab2a65548e05b7f10c29a4f8896cc19f8699382c673308a059,
        0x453ff5b333f498780c42037544b6a0a4561886207890e10106952b2b868ac9];
    let mut siloed_tags = [0; 4];
    for i in 0..4 { siloed_tags[i] = separated(2769976252, [claim[3], tags[i]]); }
    let mut packed = [0; 1089];
    for i in 0..1088 { packed[i + 1] = e.packed_logs[i]; }
    let mut tables = [[0; 65]; 3];
    for i in 0..64 { tables[0][i + 1] = e.tee_notes[i]; tables[1][i + 1] = e.required_nullifiers[i]; }
    for i in 0..8 { tables[2][i + 1] = e.withdrawals[i]; }
    let mut counts = [0; 3];
    let mut metadata = [0; 6];
    let mut offset = 0;
    let mut field_count = 0;
    let mut metadata_count = 0;
    for i in 0..64 {
        let active = i < n_logs;
        let length = e.log_lengths[i];
        assert(length <= 16);
        if !active { assert_eq(length, 0); }
        assert_eq(packed[if active { offset + 1 } else { 0 }], if active { length as Field } else { 0 });
        let mut selected = [false; 4];
        for k in 0..4 { selected[k] = active & (length != 0) & (e.logs[i][0] == siloed_tags[k]); }
        if selected[3] {
            assert(length >= 7);
            metadata_count += 1;
            for k in 0..6 { metadata[k] += e.logs[i][k + 1]; }
        }
        for j in 0..16 {
            let emitted = active & (j < length);
            let value = e.logs[i][j];
            if !emitted { assert_eq(value, 0); }
            assert_eq(packed[if emitted { offset + j + 2 } else { 0 }], if emitted { value } else { 0 });
            if j > 0 {
                for k in 0..3 {
                    let take = emitted & selected[k];
                    assert_eq(tables[k][if take { counts[k] + 1 } else { 0 }], if take { value } else { 0 });
                    counts[k] += take as u32;
                }
            }
        }
        if active { offset += length + 1; }
        field_count += length;
    }
    assert_eq(field_count, n_log_fields);
    assert_eq(metadata_count, 1);
    assert_eq(counts, [e.n_tee, e.n_required, e.n_withdrawals]);
    assert((e.n_tee <= 64) & (e.n_required <= 64) & (e.n_withdrawals <= 8));
    let mut tee_matches = 0;
    for i in 0..64 {
        if i >= e.n_tee { assert_eq(e.tee_notes[i], 0); }
        if i >= e.n_required { assert_eq(e.required_nullifiers[i], 0); }
        if (i < e.n_tee) & (e.tee_notes[i] == siloed) { tee_matches += 1; }
        let mut found = false;
        for j in 0..64 { found = found | ((j < n_nullifiers) & (e.required_nullifiers[i] == e.nullifiers[j])); }
        if i < e.n_required { assert(found); }
    }
    assert_eq(tee_matches, 1);
    for i in 0..8 {
        if i >= e.n_withdrawals { assert_eq(e.withdrawals[i], 0); }
        let mut found = false;
        for j in 0..8 { found = found | ((j < n_messages) & (e.withdrawals[i] == e.messages[j])); }
        if i < e.n_withdrawals { assert(found); }
    }
    let categories = separated(1426387399, [e.marker, e.fee, category(e.note_hashes, n_notes),
        category(e.nullifiers, n_nullifiers), category(e.messages, n_messages), e.public_data_hash,
        category(e.packed_logs, offset), e.public_logs_hash, e.class_log_hash]);
    let leaf = separated(1186802524, [e.tx_hash, categories]);
    assert_eq(variable_root(leaf, e.tx_index, e.tx_path, e.tx_depth), e.header[11]);
    let anchor = metadata[4];
    if anchor != tip_hash { assert_eq(root(anchor, e.anchor_index, e.anchor_path, 2982624097), tip[0]); }
    let mut key_bytes = [0; 64];
    for i in 0..4 {
        metadata[i].assert_max_bit_size::<128>();
        let bytes: [u8; 16] = metadata[i].to_be_bytes();
        for j in 0..16 { key_bytes[i * 16 + j] = bytes[j]; }
    }
    let mut content_bytes = [0; 68];
    content_bytes[0] = 0x95; content_bytes[1] = 0x8a; content_bytes[2] = 0x76; content_bytes[3] = 0x81;
    for i in 0..64 { content_bytes[i + 4] = key_bytes[i]; }
    let content = truncated_sha(content_bytes);
    let message_fields = [REGISTRY, claim[0], 0x51394c8803771853ce44a49dcb2aff8e9d9d5aada7cbc786473ad8e957d6f3,
        claim[1], content, 0x1f8eff65d91ed781c2e7a28a2ff99b7f7506b7293121b5ffcf3cd339c84d2250, metadata[5]];
    let mut message_bytes = [0; 224];
    for i in 0..7 {
        let bytes: [u8; 32] = message_fields[i].to_be_bytes();
        for j in 0..32 { message_bytes[i * 32 + j] = bytes[j]; }
    }
    assert_eq(root(truncated_sha(message_bytes), e.registration_index, e.registration_path, 2982624097), tip[2]);
    let mut signed = [0; 145];
    signed[1] = anchor; signed[2] = claim[3]; signed[3] = claim[2]; signed[4] = REGISTRY; signed[5] = siloed;
    for i in 0..64 { signed[6 + i] = e.required_nullifiers[i]; signed[71 + i] = e.tee_notes[i]; }
    signed[70] = e.n_required as Field; signed[135] = e.n_tee as Field;
    for i in 0..8 { signed[136 + i] = e.withdrawals[i]; }
    signed[144] = e.n_withdrawals as Field;
    let digest: [u8; 32] = hash(signed).to_be_bytes();
    let mut x = [0; 32]; let mut y = [0; 32];
    for i in 0..32 { x[i] = key_bytes[i]; y[i] = key_bytes[i + 32]; }
    assert(verify_ecdsa::<32, 65, Secp256k1_Fq, Secp256k1_Fr, Secp256k1>(
        Secp256k1_Fq::from_be_bytes(x), Secp256k1_Fq::from_be_bytes(y), digest,
        (Secp256k1_Fr::from_be_bytes(e.signature_r), Secp256k1_Fr::from_be_bytes(e.signature_s))));
}

fn main(claim: pub [Field; 28], tip: [Field; 23], tip_path: [Field; 30], owner: Field,
    key_hashes: [Field; 5], ivpk: EmbeddedCurvePoint, instance: [Field; 4], nhk: EmbeddedCurveScalar,
    fallback_key: EmbeddedCurvePoint, sig_s: EmbeddedCurveScalar, sig_e: EmbeddedCurveScalar,
    note: Note, evidence: Evidence) {
    state::check_state(claim, tip, tip_path, owner, key_hashes, ivpk, instance, nhk, fallback_key, sig_s, sig_e, note);
    creation(claim, tip, owner, note, evidence);
}
