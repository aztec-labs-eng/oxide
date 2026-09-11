use aztec::protocol::{address::EthAddress, traits::{Deserialize, Serialize, ToField}};
use oxide_lib::constants::L1_OPERATION_METADATA_FIELDS;

/// The condition that must hold before its L1 operation can execute.
///
/// `kind` selects which of the other fields apply, and the fields a kind does not use are zero:
/// - `IMMEDIATE` (0): immediately executable.
/// - `BALANCE` (1): executable once arbitrary `token` amount reaches `account`.
/// - `BROADCAST_BLOCK_PROVEN` (2): executable once the L2 block that carries the broadcast is proven on L1.
#[derive(Deserialize, Eq, Serialize)]
pub struct Condition {
    pub kind: u8,
    pub token: EthAddress,
    pub account: EthAddress,
}

/// The metadata prefixing the opaque calldata in the enqueued `l1_operation_event()` call. The relayer decodes
/// the public call arguments in exactly this order (see `l1_operation_calldata.ts`). The calldata follows, packed
/// into 31-byte field chunks.
pub fn build_metadata(
    target: EthAddress,
    payout_token: EthAddress,
    l1_calldata_bytes_len: u32,
    condition: Condition,
) -> [Field; L1_OPERATION_METADATA_FIELDS] {
    [
        target.to_field(),
        payout_token.to_field(),
        l1_calldata_bytes_len as Field,
        condition.kind as Field,
        condition.token.to_field(),
        condition.account.to_field(),
    ]
}

mod test {
    use super::{build_metadata, Condition};
    use aztec::protocol::address::EthAddress;
    use oxide_lib::constants::L1_OPERATION_CONDITION_BALANCE;

    // Pins the metadata wire format the relayer decodes from the broadcast tx's public call arguments. A reorder
    // or a resized field count must land here and in `l1_operation_calldata.ts` together.
    #[test]
    fn metadata_layout_is_pinned() {
        let condition = Condition {
            kind: L1_OPERATION_CONDITION_BALANCE,
            token: EthAddress::from_field(33),
            account: EthAddress::from_field(44),
        };
        let meta = build_metadata(
            EthAddress::from_field(11),
            EthAddress::from_field(22),
            7,
            condition,
        );
        assert_eq(meta, [11, 22, 7, 1, 33, 44]);
    }
}
