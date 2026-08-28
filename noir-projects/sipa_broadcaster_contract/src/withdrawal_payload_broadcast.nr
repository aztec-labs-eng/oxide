use oxide_lib::constants::WITHDRAWAL_PAYLOAD_METADATA_FIELDS;

/// The metadata prefixing an opaque future withdrawal payload. Relayers decode the enqueued public-call arguments in
/// this order: future withdrawal content hash, payload type, then payload byte length.
pub fn build_metadata(
    content_hash: Field,
    payload_type: u8,
    payload_bytes_len: u32,
) -> [Field; WITHDRAWAL_PAYLOAD_METADATA_FIELDS] {
    [content_hash, payload_type as Field, payload_bytes_len as Field]
}

mod test {
    use super::build_metadata;

    #[test]
    fn metadata_layout_is_pinned() {
        assert_eq(build_metadata(11, 2, 7), [11, 2, 7]);
    }
}
