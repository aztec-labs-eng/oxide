use aztec::protocol::{address::EthAddress, traits::ToField};
use oxide_lib::constants::REGISTRATION_BROADCAST_METADATA_FIELDS;

/// The metadata prefixing the registration sweep payload in the enqueued `registration_sipa_event()` call. The
/// relayer decodes the public call arguments in exactly this order (see `registration_broadcast.ts`): the five
/// plain SIPA fields it predicts the address from, then the payload byte length. The payload itself (the
/// abi-encoded registration sweep arguments) follows, packed into 31-byte field chunks.
pub fn build_metadata(
    recipient_commitment: Field,
    recovery_address: EthAddress,
    deposit_pool: EthAddress,
    deposit_fee_store: EthAddress,
    resweepable: bool,
    payload_bytes_len: u32,
) -> [Field; REGISTRATION_BROADCAST_METADATA_FIELDS] {
    [
        recipient_commitment,
        recovery_address.to_field(),
        deposit_pool.to_field(),
        deposit_fee_store.to_field(),
        resweepable as Field,
        payload_bytes_len as Field,
    ]
}

mod test {
    use super::build_metadata;
    use aztec::protocol::{address::EthAddress, traits::FromField};

    // Pins the metadata wire format the relayer decodes from the broadcast tx's public call arguments. A reorder or
    // a resized field count must land here and in `registration_broadcast.ts` together.
    #[test]
    fn metadata_layout_is_pinned() {
        let meta = build_metadata(
            11,
            EthAddress::from_field(22),
            EthAddress::from_field(33),
            EthAddress::from_field(44),
            true,
            7,
        );
        assert_eq(meta, [11, 22, 33, 44, 1, 7]);
    }
}
