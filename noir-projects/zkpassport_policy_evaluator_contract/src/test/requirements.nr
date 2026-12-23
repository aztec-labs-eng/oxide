use crate::{requirements::{compile, MAX_NATIONALITIES}, test::{code, pack, Requirements}};
use zkpassport_aztec_verifier::commitments::nationality_exclusion_commitment_sorted;

/// Fixed values, which a client that packs requirements must also give.
#[test]
fn requirements_have_a_fixed_encoding() {
    let words = Requirements {
        age_min: 18,
        sanctions: 2,
        face_match: 1,
        methods: 6,
        included: ["DEU", "FRA", "ITA", "NLD"],
        excluded: ["IRN", "PRK"],
    }
        .pack();

    assert_eq(words[0], 0x020406010212);
    assert_eq(words[1], 0x49524e4e4c44495441465241444555);
    assert_eq(words[2], 0x50524b);
    let _ = compile(words);
}

fn one_code(country: str<3>) -> [u32; MAX_NATIONALITIES] {
    let mut codes = [0; MAX_NATIONALITIES];
    codes[0] = code(country);
    codes
}

/// AAA, AAB and so on: strictly ascending.
fn all_codes() -> [u32; MAX_NATIONALITIES] {
    let mut codes = [0; MAX_NATIONALITIES];
    for i in 0..MAX_NATIONALITIES {
        codes[i] = 0x410000 | ((0x41 + i / 26) << 8) | (0x41 + i % 26);
    }
    codes
}

#[test]
fn the_largest_list_compiles_to_the_commitment_of_the_library() {
    let compiled = compile(pack([0, 0, 0, 0, 0, MAX_NATIONALITIES as u8], all_codes()));

    assert_eq(compiled.checks[5], nationality_exclusion_commitment_sorted(all_codes()));
}

#[test(should_fail_with = "too many nationalities")]
fn two_lists_longer_than_the_words_fail() {
    let _ = compile(pack([0, 0, 0, 0, 1, MAX_NATIONALITIES as u8], all_codes()));
}

#[test(should_fail_with = "wrong number of nationalities")]
fn a_count_above_the_codes_fails() {
    let _ = compile(pack([0, 0, 0, 0, 0, 2], one_code("PRK")));
}

#[test(should_fail_with = "wrong number of nationalities")]
fn a_code_after_the_lists_fails() {
    let _ = compile(pack([0, 0, 0, 0, 0, 0], one_code("PRK")));
}

#[test(should_fail_with = "minimum age above 99")]
fn a_minimum_age_of_100_fails() {
    let _ = compile(pack([100], [0; MAX_NATIONALITIES]));
}

#[test(should_fail_with = "unknown sanctions mode")]
fn an_unknown_sanctions_mode_fails() {
    let _ = compile(pack([0, 3], [0; MAX_NATIONALITIES]));
}

#[test(should_fail_with = "unknown face match mode")]
fn an_unknown_face_match_mode_fails() {
    let _ = compile(pack([0, 0, 3], [0; MAX_NATIONALITIES]));
}

#[test(should_fail_with = "unknown verification method")]
fn an_unknown_verification_method_fails() {
    let _ = compile(pack([0, 0, 0, 8], [0; MAX_NATIONALITIES]));
}

#[test(should_fail_with = "unknown requirement")]
fn a_header_byte_with_no_meaning_fails() {
    let _ = compile(pack([0, 0, 0, 0, 0, 0, 1], [0; MAX_NATIONALITIES]));
}

#[test(should_fail_with = "unknown requirement")]
fn a_bit_above_the_codes_of_a_word_fails() {
    let mut requirements = pack([0], [0; MAX_NATIONALITIES]);
    requirements[1] = 1 << 120;

    let _ = compile(requirements);
}
