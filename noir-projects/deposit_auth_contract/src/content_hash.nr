use aztec::protocol::{address::EthAddress, hash::sha256_to_field, traits::{FromField, ToField}};

// L2 -> L1 deposit authorization message content hash. Must match `AuthorizationLib.contentHash` in
// `l1-contracts/src/core/lib/AuthorizationLib.sol`.
pub fn authorization_content_hash(
    depositor: EthAddress,
    recipient_commitment: Field,
    max_amount: u128,
    deadline: u64,
) -> Field {
    let selector: [u8; 4] = comptime {
        let h: [u8; 32] = keccak256::keccak256("authorize(address,bytes32,uint256,uint256)".as_bytes(), 42);
        [h[0], h[1], h[2], h[3]]
    };
    let depositor_bytes: [u8; 32] = depositor.to_field().to_be_bytes();
    let recipient_commitment_bytes: [u8; 32] = recipient_commitment.to_be_bytes();
    let max_amount_bytes: [u8; 32] = (max_amount as Field).to_be_bytes();
    let deadline_bytes: [u8; 32] = (deadline as Field).to_be_bytes();
    let hash_bytes = selector
        .concat(depositor_bytes)
        .concat(recipient_commitment_bytes)
        .concat(max_amount_bytes)
        .concat(deadline_bytes);
    sha256_to_field(hash_bytes)
}

// Cross-implementation parity test. The vector is in `l1-contracts/test/fixtures/authorization_vector.json`.
// `yarn-project/oxide-lib/src/authorization.test.ts` writes the `expected_*` value through `updateInlineTestData`.
// Regenerate after a change to the encoding:
//   OXIDE_GENERATE_TEST_DATA=1 yarn workspace @oxide/oxide-lib test authorization
#[test]
fn ts_parity() {
    // Fixtures must match authorization.test.ts.
    let fixture_depositor: Field = 0x11223344556677889900aabbccddeeff00112233;
    let fixture_recipient_commitment: Field = 0x2edfa85ed3d7333e199dbdf8be5c2b4887fc556a9cc1ba5fb19ac8386d4a6ee8;
    let fixture_max_amount: u128 = 10332000000000000000000;
    let fixture_deadline: u64 = 1798761600;

    // Updated by `OXIDE_GENERATE_TEST_DATA=1 yarn workspace @oxide/oxide-lib test authorization`.
    let expected_authorization_content_hash: Field = 0x009cc1e115966b8c883b8bd9da96cb1a818be7820a3b008cc9d74fdda75cff1c;

    let content = authorization_content_hash(
        EthAddress::from_field(fixture_depositor),
        fixture_recipient_commitment,
        fixture_max_amount,
        fixture_deadline,
    );
    assert_eq(content, expected_authorization_content_hash);
}
