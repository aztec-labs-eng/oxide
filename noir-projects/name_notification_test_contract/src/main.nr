use aztec::macros::aztec;

#[aztec]
pub contract NameNotificationTest {
    use aztec::{macros::functions::external, protocol::address::EthAddress};
    use oxide_lib::constants::PORTAL_CONSTANT_SECRET;

    #[external("public")]
    fn consume(content_hash: Field, name_portal: EthAddress, message_leaf_index: Field) {
        self.context.consume_l1_to_l2_message(content_hash, [PORTAL_CONSTANT_SECRET], name_portal, message_leaf_index);
    }
}
