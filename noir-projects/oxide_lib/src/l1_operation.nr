use crate::constants::L1_OPERATION_METADATA_FIELDS;
use aztec::protocol::{address::EthAddress, traits::{Deserialize, Serialize, ToField}};

/// The condition a broadcaster says must hold before its L1 operation can execute. A relayer holds the operation
/// and does not simulate it until the condition fires, then runs it through the normal quote loop and retry
/// budget. An operation still executes once: a condition only delays that one execution.
///
/// `kind` selects which of the other fields apply, and the fields a kind does not use are zero:
/// - `L1_OPERATION_CONDITION_IMMEDIATE`: executable at discovery. Refund proofs and fee-only operations.
/// - `L1_OPERATION_CONDITION_BALANCE`: executable once `token` reaches `account`. A SIPA sweep broadcast before
///   the SIPA is funded.
/// - `L1_OPERATION_CONDITION_BROADCAST_BLOCK_PROVEN`: executable once the L2 block that carries the broadcast is
///   proven on L1. An operation that acts on the output of its own L2 transaction.
///
/// The condition is unauthenticated like the rest of the broadcast tuple. A wrong condition only delays or loses
/// the broadcaster's own operation, or lands it in the relayer's normal revert budget.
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
    use crate::constants::L1_OPERATION_CONDITION_BALANCE;
    use super::{build_metadata, Condition};
    use aztec::protocol::address::EthAddress;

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
