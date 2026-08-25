use aztec::protocol::{address::EthAddress, traits::ToField};
use oxide_lib::constants::SIPA_INTENT_BROADCAST_METADATA_FIELDS;

pub fn build_metadata(
    implementation: EthAddress,
    recovery_address: EthAddress,
    deposit_pool: EthAddress,
    deposit_fee_store: EthAddress,
    resweepable: bool,
    intent_payload_bytes_len: u32,
) -> [Field; SIPA_INTENT_BROADCAST_METADATA_FIELDS] {
    [
        implementation.to_field(),
        recovery_address.to_field(),
        deposit_pool.to_field(),
        deposit_fee_store.to_field(),
        resweepable as Field,
        intent_payload_bytes_len as Field,
    ]
}

mod test {
    use super::build_metadata;
    use aztec::protocol::address::EthAddress;

    #[test]
    fn metadata_layout_is_pinned() {
        let meta = build_metadata(
            EthAddress::from_field(11),
            EthAddress::from_field(22),
            EthAddress::from_field(33),
            EthAddress::from_field(44),
            true,
            7,
        );
        assert_eq(meta, [11, 22, 33, 44, 1, 7]);
    }
}
