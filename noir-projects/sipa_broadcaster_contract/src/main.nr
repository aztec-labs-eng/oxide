use aztec::macros::aztec;

pub mod condition;
pub mod sipa_note;

#[aztec]
pub contract SIPABroadcaster {
    use crate::condition::Condition;
    use crate::sipa_note::SIPANote;
    use aztec::{
        context::PrivateContext,
        macros::{events::event, functions::external, storage::storage},
        messages::delivery::MessageDelivery,
        note::{constants::MAX_NOTES_PER_PAGE, note_viewer_options::NoteViewerOptions},
        protocol::{
            abis::function_selector::FunctionSelector,
            address::{AztecAddress, EthAddress},
            traits::{Serialize, ToField},
        },
        state_vars::{Owned, PrivateSet},
    };
    use oxide_lib::constants::{
        L1_OPERATION_CALLDATA_FIELDS_128K, L1_OPERATION_CALLDATA_FIELDS_16K, L1_OPERATION_CALLDATA_FIELDS_2K,
        L1_OPERATION_CALLDATA_FIELDS_32K, L1_OPERATION_CALLDATA_FIELDS_4K, L1_OPERATION_CALLDATA_FIELDS_64K,
        L1_OPERATION_METADATA_FIELDS,
    };

    #[event]
    struct L1Operation {}

    #[storage]
    struct Storage<Context> {
        notes: Owned<PrivateSet<SIPANote, Context>, Context>,
    }

    #[external("private")]
    fn broadcast_sipa(
        recipient: AztecAddress,
        shared_secret_salt: Field,
        resweepable: bool,
        intent_hash_hi: u128,
        intent_hash_lo: u128,
        target: EthAddress,
        payout_token: EthAddress,
        l1_calldata_bytes_len: u32,
        l1_calldata: [Field; L1_OPERATION_CALLDATA_FIELDS_4K],
        condition: Condition,
    ) {
        let note = SIPANote { shared_secret_salt, resweepable, intent_hash_hi, intent_hash_lo };
        self.storage.notes.at(recipient).insert(note).deliver(MessageDelivery::onchain_unconstrained());

        enqueue_l1_operation(
            self.context,
            target,
            payout_token,
            l1_calldata_bytes_len,
            l1_calldata,
            condition,
        );
    }

    #[external("utility")]
    unconstrained fn get_sipa_notes(recipient: AztecAddress, offset: u32) -> BoundedVec<SIPANote, MAX_NOTES_PER_PAGE> {
        let options = NoteViewerOptions::new().set_offset(offset);
        self.storage.notes.at(recipient).view_notes(options)
    }

    // L1 operation broadcasts come in size tiers so a broadcast only proves the capacity it needs;
    // tier sizes live in oxide_lib::constants and are mirrored to TS for the relayer decoder.

    #[external("private")]
    fn broadcast_l1_operation_2k(
        target: EthAddress,
        payout_token: EthAddress,
        l1_calldata_bytes_len: u32,
        l1_calldata: [Field; L1_OPERATION_CALLDATA_FIELDS_2K],
        condition: Condition,
    ) {
        enqueue_l1_operation(
            self.context,
            target,
            payout_token,
            l1_calldata_bytes_len,
            l1_calldata,
            condition,
        );
    }

    #[external("private")]
    fn broadcast_l1_operation_pair_2k(
        targets: [EthAddress; 2],
        payout_tokens: [EthAddress; 2],
        l1_calldata_bytes_lens: [u32; 2],
        l1_calldatas: [[Field; L1_OPERATION_CALLDATA_FIELDS_2K]; 2],
        conditions: [Condition; 2],
    ) {
        for i in 0..2 {
            enqueue_l1_operation(
                self.context,
                targets[i],
                payout_tokens[i],
                l1_calldata_bytes_lens[i],
                l1_calldatas[i],
                conditions[i],
            );
        }
    }

    #[external("private")]
    fn broadcast_l1_operation_4k(
        target: EthAddress,
        payout_token: EthAddress,
        l1_calldata_bytes_len: u32,
        l1_calldata: [Field; L1_OPERATION_CALLDATA_FIELDS_4K],
        condition: Condition,
    ) {
        enqueue_l1_operation(
            self.context,
            target,
            payout_token,
            l1_calldata_bytes_len,
            l1_calldata,
            condition,
        );
    }

    #[external("private")]
    fn broadcast_l1_operation_16k(
        target: EthAddress,
        payout_token: EthAddress,
        l1_calldata_bytes_len: u32,
        l1_calldata: [Field; L1_OPERATION_CALLDATA_FIELDS_16K],
        condition: Condition,
    ) {
        enqueue_l1_operation(
            self.context,
            target,
            payout_token,
            l1_calldata_bytes_len,
            l1_calldata,
            condition,
        );
    }

    #[external("private")]
    fn broadcast_l1_operation_32k(
        target: EthAddress,
        payout_token: EthAddress,
        l1_calldata_bytes_len: u32,
        l1_calldata: [Field; L1_OPERATION_CALLDATA_FIELDS_32K],
        condition: Condition,
    ) {
        enqueue_l1_operation(
            self.context,
            target,
            payout_token,
            l1_calldata_bytes_len,
            l1_calldata,
            condition,
        );
    }

    #[external("private")]
    fn broadcast_l1_operation_64k(
        target: EthAddress,
        payout_token: EthAddress,
        l1_calldata_bytes_len: u32,
        l1_calldata: [Field; L1_OPERATION_CALLDATA_FIELDS_64K],
        condition: Condition,
    ) {
        enqueue_l1_operation(
            self.context,
            target,
            payout_token,
            l1_calldata_bytes_len,
            l1_calldata,
            condition,
        );
    }

    #[external("private")]
    fn broadcast_l1_operation_128k(
        target: EthAddress,
        payout_token: EthAddress,
        l1_calldata_bytes_len: u32,
        l1_calldata: [Field; L1_OPERATION_CALLDATA_FIELDS_128K],
        condition: Condition,
    ) {
        enqueue_l1_operation(
            self.context,
            target,
            payout_token,
            l1_calldata_bytes_len,
            l1_calldata,
            condition,
        );
    }

    #[contract_library_method]
    fn enqueue_l1_operation<let N: u32>(
        context: &mut PrivateContext,
        target: EthAddress,
        payout_token: EthAddress,
        l1_calldata_bytes_len: u32,
        l1_calldata: [Field; N],
        condition: Condition,
    ) {
        let metadata: [Field; L1_OPERATION_METADATA_FIELDS] = [
            target.to_field(),
            payout_token.to_field(),
            l1_calldata_bytes_len as Field,
            condition.kind as Field,
            condition.token.to_field(),
            condition.recipient.to_field(),
        ];
        context.call_public_function(
            context.this_address(),
            comptime { FunctionSelector::from_signature("l1_operation_event()") },
            metadata.concat(l1_calldata.serialize()),
            false,
        );
    }

    // We don't declare here target, payout_token and l1_calldata so we can save on gas
    // We won't emit it anyway, as we don't need long lived DA, just the window while
    // this tx is submitted -> finalized
    #[external("public")]
    fn l1_operation_event() {
        self.emit(L1Operation {});
    }
}
