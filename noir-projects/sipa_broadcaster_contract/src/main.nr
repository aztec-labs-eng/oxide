use aztec::macros::aztec;

pub mod sipa_broadcast;
pub mod sipa_note;

#[aztec]
pub contract SIPABroadcaster {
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
        L1_OPERATION_METADATA_FIELDS, SIPA_INTENT_PAYLOAD_FIELDS_LARGE, SIPA_INTENT_PAYLOAD_FIELDS_SMALL,
        SIPA_INTENT_PAYLOAD_FIELDS_XLARGE,
    };

    #[event]
    struct L1Operation {}

    // Signals a SIPA broadcast; the intent lives in the enqueued call's arguments, not the event.
    #[event]
    struct SIPABroadcast {}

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
        l1_calldata: [Field; L1_OPERATION_CALLDATA_FIELDS_2K],
        readiness_kind: Field,
        readiness_token: EthAddress,
        readiness_account: EthAddress,
    ) {
        let note = SIPANote { shared_secret_salt, resweepable, intent_hash_hi, intent_hash_lo };
        self.storage.notes.at(recipient).insert(note).deliver(MessageDelivery::onchain_unconstrained());

        enqueue_l1_operation(
            self.context,
            target,
            payout_token,
            l1_calldata_bytes_len,
            l1_calldata,
            readiness_kind,
            readiness_token,
            readiness_account,
        );
    }

    // Broadcasts a SIPA to its recipient and to relayers. The recipient gets a private `SIPANote` it re-derives the
    // SIPA address from; the relayer gets the intent through the enqueued public call's arguments — short-lived DA
    // held until the tx finalizes, signalled by the `SIPABroadcast` log. `intent_payload` is the opaque abi-encoded
    // `(intentData, proofs)` the relayer sweeps with (`abi.encode(recipientCommitment)` for a deposit, the record
    // plus proofs for registration), packed into 31-byte field chunks. Everything the relayer reads is public: the
    // sweep re-verifies every field on-chain, so a forged broadcast only wastes the caller's gas. Unconstrained note
    // delivery is sufficient: the resolver is trusted to broadcast honestly.
    //
    // The payload comes in size tiers so a broadcast only pays the DA its intent needs: the declared array size is
    // what rides the enqueued call's arguments, used or not. A deposit fits the small tier, registration the large
    // one, and the xlarge tier is headroom. Tier sizes live in oxide_lib::constants and are mirrored to TS for the
    // relayer decoder; every tier enqueues the same `sipa_broadcast_event()`, which is what the relayer matches on.
    #[external("private")]
    fn broadcast_sipa_small(
        recipient: AztecAddress,
        shared_secret_salt: Field,
        intent_hash_hi: u128,
        intent_hash_lo: u128,
        implementation: EthAddress,
        recovery_address: EthAddress,
        deposit_pool: EthAddress,
        resweepable: bool,
        intent_payload_bytes_len: u32,
        intent_payload: [Field; SIPA_INTENT_PAYLOAD_FIELDS_SMALL],
    ) {
        let note = SIPANote { shared_secret_salt, resweepable, intent_hash_hi, intent_hash_lo };
        self.storage.notes.at(recipient).insert(note).deliver(MessageDelivery::onchain_unconstrained());

        enqueue_sipa_broadcast(
            self.context,
            implementation,
            recovery_address,
            deposit_pool,
            resweepable,
            intent_payload_bytes_len,
            intent_payload,
        );
    }

    #[external("private")]
    fn broadcast_sipa_large(
        recipient: AztecAddress,
        shared_secret_salt: Field,
        intent_hash_hi: u128,
        intent_hash_lo: u128,
        implementation: EthAddress,
        recovery_address: EthAddress,
        deposit_pool: EthAddress,
        resweepable: bool,
        intent_payload_bytes_len: u32,
        intent_payload: [Field; SIPA_INTENT_PAYLOAD_FIELDS_LARGE],
    ) {
        let note = SIPANote { shared_secret_salt, resweepable, intent_hash_hi, intent_hash_lo };
        self.storage.notes.at(recipient).insert(note).deliver(MessageDelivery::onchain_unconstrained());

        enqueue_sipa_broadcast(
            self.context,
            implementation,
            recovery_address,
            deposit_pool,
            resweepable,
            intent_payload_bytes_len,
            intent_payload,
        );
    }

    #[external("private")]
    fn broadcast_sipa_xlarge(
        recipient: AztecAddress,
        shared_secret_salt: Field,
        intent_hash_hi: u128,
        intent_hash_lo: u128,
        implementation: EthAddress,
        recovery_address: EthAddress,
        deposit_pool: EthAddress,
        resweepable: bool,
        intent_payload_bytes_len: u32,
        intent_payload: [Field; SIPA_INTENT_PAYLOAD_FIELDS_XLARGE],
    ) {
        let note = SIPANote { shared_secret_salt, resweepable, intent_hash_hi, intent_hash_lo };
        self.storage.notes.at(recipient).insert(note).deliver(MessageDelivery::onchain_unconstrained());

        enqueue_sipa_broadcast(
            self.context,
            implementation,
            recovery_address,
            deposit_pool,
            resweepable,
            intent_payload_bytes_len,
            intent_payload,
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
        readiness_kind: Field,
        readiness_token: EthAddress,
        readiness_account: EthAddress,
    ) {
        enqueue_l1_operation(
            self.context,
            target,
            payout_token,
            l1_calldata_bytes_len,
            l1_calldata,
            readiness_kind,
            readiness_token,
            readiness_account,
        );
    }

    #[external("private")]
    fn broadcast_l1_operation_4k(
        target: EthAddress,
        payout_token: EthAddress,
        l1_calldata_bytes_len: u32,
        l1_calldata: [Field; L1_OPERATION_CALLDATA_FIELDS_4K],
        readiness_kind: Field,
        readiness_token: EthAddress,
        readiness_account: EthAddress,
    ) {
        enqueue_l1_operation(
            self.context,
            target,
            payout_token,
            l1_calldata_bytes_len,
            l1_calldata,
            readiness_kind,
            readiness_token,
            readiness_account,
        );
    }

    #[external("private")]
    fn broadcast_l1_operation_16k(
        target: EthAddress,
        payout_token: EthAddress,
        l1_calldata_bytes_len: u32,
        l1_calldata: [Field; L1_OPERATION_CALLDATA_FIELDS_16K],
        readiness_kind: Field,
        readiness_token: EthAddress,
        readiness_account: EthAddress,
    ) {
        enqueue_l1_operation(
            self.context,
            target,
            payout_token,
            l1_calldata_bytes_len,
            l1_calldata,
            readiness_kind,
            readiness_token,
            readiness_account,
        );
    }

    #[external("private")]
    fn broadcast_l1_operation_32k(
        target: EthAddress,
        payout_token: EthAddress,
        l1_calldata_bytes_len: u32,
        l1_calldata: [Field; L1_OPERATION_CALLDATA_FIELDS_32K],
        readiness_kind: Field,
        readiness_token: EthAddress,
        readiness_account: EthAddress,
    ) {
        enqueue_l1_operation(
            self.context,
            target,
            payout_token,
            l1_calldata_bytes_len,
            l1_calldata,
            readiness_kind,
            readiness_token,
            readiness_account,
        );
    }

    #[external("private")]
    fn broadcast_l1_operation_64k(
        target: EthAddress,
        payout_token: EthAddress,
        l1_calldata_bytes_len: u32,
        l1_calldata: [Field; L1_OPERATION_CALLDATA_FIELDS_64K],
        readiness_kind: Field,
        readiness_token: EthAddress,
        readiness_account: EthAddress,
    ) {
        enqueue_l1_operation(
            self.context,
            target,
            payout_token,
            l1_calldata_bytes_len,
            l1_calldata,
            readiness_kind,
            readiness_token,
            readiness_account,
        );
    }

    #[external("private")]
    fn broadcast_l1_operation_128k(
        target: EthAddress,
        payout_token: EthAddress,
        l1_calldata_bytes_len: u32,
        l1_calldata: [Field; L1_OPERATION_CALLDATA_FIELDS_128K],
        readiness_kind: Field,
        readiness_token: EthAddress,
        readiness_account: EthAddress,
    ) {
        enqueue_l1_operation(
            self.context,
            target,
            payout_token,
            l1_calldata_bytes_len,
            l1_calldata,
            readiness_kind,
            readiness_token,
            readiness_account,
        );
    }

    // `readiness_*` is the condition a relayer holds the operation until: the kind plus its fields, zero where
    // the kind does not use them. It is unauthenticated like the rest of the tuple, so a wrong readiness only
    // delays or loses the broadcaster's own operation. See `L1_OPERATION_READINESS_*` in oxide_lib::constants.
    #[contract_library_method]
    fn enqueue_l1_operation<let N: u32>(
        context: &mut PrivateContext,
        target: EthAddress,
        payout_token: EthAddress,
        l1_calldata_bytes_len: u32,
        l1_calldata: [Field; N],
        readiness_kind: Field,
        readiness_token: EthAddress,
        readiness_account: EthAddress,
    ) {
        let metadata: [Field; L1_OPERATION_METADATA_FIELDS] = [
            target.to_field(),
            payout_token.to_field(),
            l1_calldata_bytes_len as Field,
            readiness_kind,
            readiness_token.to_field(),
            readiness_account.to_field(),
        ];
        context.call_public_function(
            context.this_address(),
            comptime { FunctionSelector::from_signature("l1_operation_event()") },
            metadata.concat(l1_calldata.serialize()),
            false,
        );
    }

    #[contract_library_method]
    fn enqueue_sipa_broadcast<let N: u32>(
        context: &mut PrivateContext,
        implementation: EthAddress,
        recovery_address: EthAddress,
        deposit_pool: EthAddress,
        resweepable: bool,
        intent_payload_bytes_len: u32,
        intent_payload: [Field; N],
    ) {
        let metadata = crate::sipa_broadcast::build_metadata(
            implementation,
            recovery_address,
            deposit_pool,
            resweepable,
            intent_payload_bytes_len,
        );
        context.call_public_function(
            context.this_address(),
            comptime { FunctionSelector::from_signature("sipa_broadcast_event()") },
            metadata.concat(intent_payload.serialize()),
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

    // The metadata + payload are the enqueued call's arguments, held node-side until the tx finalizes; the event is
    // only the discovery signal the relayer polls for.
    #[external("public")]
    fn sipa_broadcast_event() {
        self.emit(SIPABroadcast {});
    }
}
