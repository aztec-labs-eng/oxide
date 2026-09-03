use aztec::protocol::{address::EthAddress, traits::ToField};
use oxide_lib::constants::SIPA_INTENT_BROADCAST_METADATA_FIELDS;

/// The metadata prefixing the opaque intent payload in the enqueued `sipa_broadcast_event()` call. The relayer
/// decodes the public call arguments in exactly this order (see `sipa_broadcast.ts`): the fields it predicts the
/// SIPA address from, then the payload byte length. The payload (the abi-encoded `(intentData, proofs)`) follows,
/// packed into 31-byte field chunks. `intentHash` is not carried: the relayer recomputes it as
/// `keccak256(intentData)`, and the sweep re-checks it on-chain.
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
    use oxide_lib::constants::{
        SIPA_INTENT_BROADCAST_METADATA_FIELDS, SIPA_INTENT_PAYLOAD_FIELDS_LARGE, SIPA_INTENT_PAYLOAD_FIELDS_SMALL,
    };

    // Pins the metadata wire format the relayer decodes from the broadcast tx's public call arguments. A reorder
    // or a resized field count must land here and in `sipa_broadcast.ts` together.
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

    // The arguments each tier enqueues on `sipa_broadcast_event()`: the metadata plus that tier's payload array. The
    // relayer only decodes a public call whose argument count is one of these plus the dispatched selector, so a
    // resized tier that misses `sipa_broadcast.ts` strands broadcasts silently.
    #[test]
    fn tier_enqueued_arg_counts_are_pinned() {
        assert_eq(SIPA_INTENT_BROADCAST_METADATA_FIELDS + SIPA_INTENT_PAYLOAD_FIELDS_SMALL, 14);
        assert_eq(SIPA_INTENT_BROADCAST_METADATA_FIELDS + SIPA_INTENT_PAYLOAD_FIELDS_LARGE, 86);
    }
}
