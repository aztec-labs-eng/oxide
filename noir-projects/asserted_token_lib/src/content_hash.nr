use aztec::protocol::{
    address::{AztecAddress, EthAddress},
    hash::sha256_to_field,
    traits::{FromField, ToField},
};

// Oxide deposit/withdraw uses a constant zero-secret since there is no per-deposit secret
// to exchange. `compute_secret_hash(CONSTANT_SECRET)` must equal the TEEPortal.sol
// `CONSTANT_SECRET_HASH` constant (0x1f8eff65d91ed781c2e7a28a2ff99b7f7506b7293121b5ffcf3cd339c84d2250).
// The TEEPortal.sol value is the poseidon2 output of this secret under `DOM_SEP__SECRET_HASH`;
// do not rederive it here.
pub global CONSTANT_SECRET: Field = 0;

// Oxide-specific domain separator for the stealth recipient hash. Bytes spell
// "OXIDE_BRIDGE_V1\0" so future reviewers can eyeball the layout. Do not reuse
// this value for any other hash in the project - that's what domain separators
// are for.
pub global DOMAIN_MAGIC: [u8; 16] = [
    0x4f, 0x58, 0x49, 0x44, 0x45, 0x5f, 0x42, 0x52, 0x49, 0x44, 0x47, 0x45, 0x5f, 0x56, 0x31, 0x00,
];

// L1 -> L2 claim message content hash. Must match `TEEPortal.sol::deposit`.
pub fn get_claim_content_hash(
    message_secret: Field,
    recipient: AztecAddress,
    amount: u128,
) -> Field {
    let recipient_hash = compute_stealth_recipient_hash(message_secret, recipient);
    let content_hash = compute_claim_content_hash(recipient_hash, amount);
    content_hash
}

// L1 -> L2 signer-registration message content hash. Must match
// `TEEPortal.sol::registerTee`, which calls
// `sha256ToField(abi.encodeWithSignature("register_signer(bytes32,bytes32)", x, y))`
// byte-for-byte: 4-byte selector || 32-byte x || 32-byte y = 68 bytes.
//
// Each secp256k1 coordinate is wider than a BN254 field, so callers pass each as a (hi, lo)
// u128-bounded field pair: hi holds bytes [0..16] and lo holds bytes [16..32] of the 32-byte
// coordinate, big-endian.
pub fn get_register_signer_content_hash(
    pub_key_x_hi: Field,
    pub_key_x_lo: Field,
    pub_key_y_hi: Field,
    pub_key_y_lo: Field,
) -> Field {
    // Each half is bounded to fit in a u128 (16 bytes). `Field::to_be_bytes::<16>` returns the
    // big-endian 16-byte encoding; bytes above 2^128 would silently truncate, so callers must
    // ensure each half is in range.
    let x_hi_bytes: [u8; 16] = pub_key_x_hi.to_be_bytes();
    let x_lo_bytes: [u8; 16] = pub_key_x_lo.to_be_bytes();
    let y_hi_bytes: [u8; 16] = pub_key_y_hi.to_be_bytes();
    let y_lo_bytes: [u8; 16] = pub_key_y_lo.to_be_bytes();

    let selector: [u8; 4] = comptime {
        let h: [u8; 32] = keccak256::keccak256("register_signer(bytes32,bytes32)".as_bytes(), 32);
        [h[0], h[1], h[2], h[3]]
    };
    let hash_bytes =
        selector.concat(x_hi_bytes).concat(x_lo_bytes).concat(y_hi_bytes).concat(y_lo_bytes);
    sha256_to_field(hash_bytes)
}

// L2 -> L1 withdraw message content hash. Must match the Solidity decode on the portal side.
pub fn get_withdraw_content_hash(
    l1_recipient: EthAddress,
    amount: u128,
    processor_tip: u128,
    prover_tip: u128,
    randomness: Field,
) -> Field {
    let selector: [u8; 4] = comptime {
        let h: [u8; 32] = keccak256::keccak256(
            "tippedWithdraw(address,uint256,uint256,uint256,uint256)".as_bytes(),
            55,
        );
        [h[0], h[1], h[2], h[3]]
    };
    let recipient_bytes: [u8; 32] = l1_recipient.to_field().to_be_bytes();
    let amount_bytes: [u8; 32] = (amount as Field).to_be_bytes();
    let processor_tip_bytes: [u8; 32] = (processor_tip as Field).to_be_bytes();
    let prover_tip_bytes: [u8; 32] = (prover_tip as Field).to_be_bytes();
    let randomness_bytes: [u8; 32] = randomness.to_be_bytes();
    let hash_bytes = selector
        .concat(recipient_bytes)
        .concat(amount_bytes)
        .concat(processor_tip_bytes)
        .concat(prover_tip_bytes)
        .concat(randomness_bytes);
    sha256_to_field(hash_bytes)
}

// The `recipientHash` the depositor passes to TEEPortal.sol must be derived from
// this exact formula. The TS helper must be a byte-for-byte mirror of this,
// pinned by a shared test vector.
// Layout: DOMAIN_MAGIC(16) || message_secret(32) || recipient(32) = 80 bytes.
fn compute_stealth_recipient_hash(message_secret: Field, recipient: AztecAddress) -> Field {
    let secret_bytes: [u8; 32] = message_secret.to_be_bytes();
    let recipient_bytes: [u8; 32] = recipient.to_field().to_be_bytes();
    let hash_bytes = DOMAIN_MAGIC.concat(secret_bytes).concat(recipient_bytes);
    sha256_to_field(hash_bytes)
}

// L1 -> L2 claim message content hash. Must match `TEEPortal.sol::deposit`, which calls
// `sha256ToField(abi.encodeWithSignature("claim(bytes32,uint256)", recipientHash, amount))`
// byte-for-byte: 4-byte selector || 32-byte recipient hash || 32-byte amount = 68 bytes.
fn compute_claim_content_hash(recipient_hash: Field, amount: u128) -> Field {
    let selector: [u8; 4] = comptime {
        let h: [u8; 32] = keccak256::keccak256("claim(bytes32,uint256)".as_bytes(), 22);
        [h[0], h[1], h[2], h[3]]
    };
    let recipient_bytes: [u8; 32] = recipient_hash.to_be_bytes();
    let amount_bytes: [u8; 32] = (amount as Field).to_be_bytes();
    let hash_bytes = selector.concat(recipient_bytes).concat(amount_bytes);
    sha256_to_field(hash_bytes)
}

// Cross-implementation parity test. The `expected_*` values are written by the TS test at
// `yarn-project/oxide-lib/src/content_hash.test.ts` via `updateInlineTestData`. Regenerate after
// touching either implementation:
//   OXIDE_GENERATE_TEST_DATA=1 yarn workspace @oxide/oxide-lib test content_hash
#[test]
fn ts_parity() {
    // Fixtures must match content_hash.test.ts.
    let fixture_message_secret: Field =
        0x1111222233334444555566667777888899990000aaaabbbbccccddddeeeeffff;
    let fixture_l2_recipient: Field =
        0x0ead00000000000000000000000000000000000000000000000000000000bee0;
    let fixture_l1_recipient: Field = 0xaabbccddeeff00112233445566778899aabbccdd;
    let fixture_amount: u128 = 1234567890;
    let fixture_processor_tip: u128 = 225588;
    let fixture_prover_tip: u128 = 75317531;
    let fixture_randomness: Field =
        0x2222333344445555666677778888999900001111aaaabbbbccccddddeeeeffff;

    // Updated by `OXIDE_GENERATE_TEST_DATA=1 yarn workspace @oxide/oxide-lib test content_hash`.
    let expected_stealth_recipient_hash: Field =
        0x00338fb3abc488b18b3091a03d1ca239a88f909e53bffa88a59e3cae0509cf16;
    let expected_claim_content_hash: Field =
        0x008b31f5bf0957047c627717223328f9a2e3a58ae1aeac006280dfeaac6024c7;
    let expected_withdraw_content_hash: Field =
        0x00ac3bc2951310a614dc2a9eb6c37b9ccafb69225a61b09d34207f693d944ec1;

    let recipient = AztecAddress::from_field(fixture_l2_recipient);
    let l1_recipient = EthAddress::from_field(fixture_l1_recipient);

    let stealth = compute_stealth_recipient_hash(fixture_message_secret, recipient);
    assert_eq(stealth, expected_stealth_recipient_hash);

    let claim = compute_claim_content_hash(stealth, fixture_amount);
    assert_eq(claim, expected_claim_content_hash);

    let withdraw = get_withdraw_content_hash(
        l1_recipient,
        fixture_amount,
        fixture_processor_tip,
        fixture_prover_tip,
        fixture_randomness,
    );
    assert_eq(withdraw, expected_withdraw_content_hash);
}

// `get_withdraw_content_hash` takes `amount: u128`, so any caller-supplied Field above the u128
// range silently truncates on the cast. The TS side has no such bound check -- it packs the full
// 32-byte big-endian encoding of the bigint. This test recomputes the hash with the truncated
// amount and asserts it equals the TS hash computed from the pre-truncated bigint, while
// diverging from the TS hash computed from the full over-u128 value. Caller bugs that overflow
// u128 land in the gap between these two pinned values.
#[test]
fn withdraw_u128_boundary() {
    // Fixtures must match content_hash.test.ts.
    let fixture_l1_recipient: Field = 0xaabbccddeeff00112233445566778899aabbccdd;
    // 2^128 | (full lower-128 bits). Bit 128 is above the u128 boundary; the lower 128 bits are
    // what `as u128` keeps.
    let fixture_over_u128_amount: Field = 0x1deadbeefcafebabe1234567890abcdef;
    let fixture_processor_tip: u128 = 225588;
    let fixture_prover_tip: u128 = 75317531;
    let fixture_randomness: Field =
        0x2222333344445555666677778888999900001111aaaabbbbccccddddeeeeffff;

    // Updated by `OXIDE_GENERATE_TEST_DATA=1 yarn workspace @oxide/oxide-lib test content_hash`.
    let expected_withdraw_over_u128_hash: Field =
        0x00a9ca39e9d740945adad841435c69241a1567d2f165338a16d1e9b7e26b68ed;
    let expected_withdraw_truncated_hash: Field =
        0x002960a2e2dbfe4656475382d14fd1e00cfbc390f67ecf257b7e1a80c7b2ab61;

    let l1_recipient = EthAddress::from_field(fixture_l1_recipient);
    let truncated_amount: u128 = fixture_over_u128_amount as u128;
    let computed = get_withdraw_content_hash(
        l1_recipient,
        truncated_amount,
        fixture_processor_tip,
        fixture_prover_tip,
        fixture_randomness,
    );

    // Truncated form: matches TS's hash with the pre-truncated bigint.
    assert_eq(computed, expected_withdraw_truncated_hash);
    // Diverges from TS's hash with the full over-u128 bigint.
    assert(computed != expected_withdraw_over_u128_hash);
}
