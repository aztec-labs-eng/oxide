use aztec::macros::aztec;

mod k1_verify;
mod randomness;
mod asserted_note;
mod effects;
mod validation;
mod delivery;
mod da;
mod balance;
mod withdrawal;
mod strict_mode;
mod utils;

#[aztec(::aztec::macros::AztecConfig::new().custom_message_handler(crate::delivery::note_handler))]
pub contract AssertedToken {
    use crate::{
        asserted_note::AssertedNote,
        da::{
            load_tee_metadata_da_capsule, prepare_tee_exit_message_hashes_da_component_logs,
            prepare_tee_notes_da_component_logs, prepare_tee_required_nullifiers_da_component_logs,
            TEE_METADATA_DA_TAG,
        },
        delivery::deliver_note,
        effects::emit_nullification_effect,
        randomness::{next_randomness, store_randomness_index},
        withdrawal::publish_withdrawal,
    };
    use asserted_token_lib::content_hash::{
        CONSTANT_SECRET, get_claim_content_hash, get_register_signer_content_hash,
        get_withdraw_content_hash,
    };
    use aztec::{
        authwit::auth::assert_current_call_valid_authwit,
        context::PrivateContext,
        macros::{
            events::event,
            functions::{external, initializer, internal, only_self, view},
            storage::storage,
        },
        messages::message_delivery::MessageDelivery,
        note::{lifecycle::destroy_note, note_getter_options::NoteGetterOptions},
        protocol::{
            address::{AztecAddress, EthAddress},
            constants::CONTRACT_INSTANCE_REGISTRY_CONTRACT_ADDRESS,
            hash::poseidon2_hash,
            traits::Serialize,
        },
        state_vars::{Map, Owned, PrivateSet, PublicImmutable, PublicMutable},
    };
    use compressed_string::FieldCompressedString;
    use contract_instance_registry::ContractInstanceRegistry;

    global INITIAL_TRANSFER_CALL_MAX_NOTES: u32 = 2;
    global RECURSIVE_TRANSFER_CALL_MAX_NOTES: u32 = 8;

    // Offchain event emitted on private-to-private transfers. Delivered to the
    // recipient over the offchain message channel so XMTP / receiver-side
    // tooling can verify a signed transfer envelope against on-chain state.
    #[event]
    struct TransferEvent {
        pub from: AztecAddress,
        pub to: AztecAddress,
        pub amount: u128,
    }

    #[storage]
    struct Storage<Context> {
        portal_address: PublicImmutable<EthAddress, Context>,
        balances: Owned<PrivateSet<AssertedNote, Context>, Context>,
        approved_signers: Map<Field, PublicMutable<bool, Context>, Context>,
        name: PublicImmutable<FieldCompressedString, Context>,
        symbol: PublicImmutable<FieldCompressedString, Context>,
        decimals: PublicImmutable<u8, Context>,
        minter: PublicImmutable<AztecAddress, Context>,
        admin: PublicImmutable<AztecAddress, Context>,
    }

    #[external("public")]
    #[initializer]
    fn constructor(
        portal_address: EthAddress,
        name: str<31>,
        symbol: str<31>,
        decimals: u8,
        minter: AztecAddress,
        admin: AztecAddress,
    ) {
        self.storage.portal_address.initialize(portal_address);
        self.storage.name.initialize(FieldCompressedString::from_string(name));
        self.storage.symbol.initialize(FieldCompressedString::from_string(symbol));
        self.storage.decimals.initialize(decimals);
        self.storage.minter.initialize(minter);
        self.storage.admin.initialize(admin);
        ContractInstanceRegistry::at(CONTRACT_INSTANCE_REGISTRY_CONTRACT_ADDRESS)
            .set_update_delay(
                60 * 60 * 24 * 365 * 10, // 10 years.
            )
            .call(self.context)
    }

    // Consumes an L1 -> L2 registration message emitted by `TEEPortal.sol::registerTee` and writes
    // the approved-signer entry on L2. The caller supplies the secp256k1 pubkey coordinates split
    // into (hi, lo) halves (each a u128-bounded field, big-endian halves of the 32-byte coordinate);
    // this function rebuilds the content hash from them and asks `consume_l1_to_l2_message` to
    // prove the message exists. If the tuple has been tampered with, the content hash will not
    // match any inbox leaf and consumption reverts.
    //
    // The L1 storage key is the enclave's eth address, which is derived from the same pubkey by
    // L1 at registration time. L2 only needs the pubkey itself to populate `approved_signers`.
    #[external("public")]
    fn consume_signer_registration(
        pub_key_x_hi: Field,
        pub_key_x_lo: Field,
        pub_key_y_hi: Field,
        pub_key_y_lo: Field,
        message_leaf_index: Field,
    ) {
        let portal = self.storage.portal_address.read();

        let content_hash = get_register_signer_content_hash(
            pub_key_x_hi,
            pub_key_x_lo,
            pub_key_y_hi,
            pub_key_y_lo,
        );

        self.context.consume_l1_to_l2_message(
            content_hash,
            CONSTANT_SECRET,
            portal,
            message_leaf_index,
        );

        self
            .storage
            .approved_signers
            .at(poseidon2_hash([pub_key_x_hi, pub_key_x_lo, pub_key_y_hi, pub_key_y_lo]))
            .write(true);
    }

    #[external("utility")]
    unconstrained fn balance_of_private(owner: AztecAddress) -> u128 {
        crate::balance::balance_of_with_offset(self.storage.balances.at(owner), 0)
    }

    /// Resets the persistent randomness-index capsule to 0. Intended to be the first call in any
    /// BatchCall that creates notes, so that every simulation pass lands on
    /// the same randomness sequence.
    /// We'd be able to remove this if we had transient storage in the simulator (we only have read only transient storage).
    #[external("private")]
    fn reset_randomness_index() {
        // Safety: capsule writes are PXE-local and unconstrained.
        unsafe { store_randomness_index(self.context.this_address(), 0) };
    }

    // Consumes one L1 -> L2 claim message and credits `amount` into `recipient`'s
    // private balance. The caller must know `shared_secret` - the L1 depositor
    // derived `recipientHash` from the same shared_secret, so supplying the wrong
    // one produces a content hash that does not match any message in the inbox and
    // the `consume_l1_to_l2_message` call below reverts.
    //
    // The L1 content-hash encoding (`sha256("claim(bytes32,uint256)" || recipientHash
    // || amount)`) must match `TEEPortal.sol::deposit` byte-for-byte. The token's
    // L1 portal is the depositor side of this message and is read from the
    // `portal_address` public immutable set at construction.
    #[external("private")]
    fn claim(
        recipient: AztecAddress,
        amount: u128,
        shared_secret: Field,
        message_leaf_index: Field,
    ) {
        let portal = self.storage.portal_address.read();

        let content_hash = get_claim_content_hash(
            shared_secret,
            recipient,
            portal,
            self.context.chain_id(),
            amount,
        );

        self.context.consume_l1_to_l2_message(
            content_hash,
            CONSTANT_SECRET,
            portal,
            message_leaf_index,
        );

        deliver_note(
            self.context,
            self.storage.balances.at(recipient).insert(AssertedNote::create(self.context, amount)),
        );
    }

    // Debits `amount` from `from`'s private balance and emits an L2 -> L1 message the
    // L1 `TEEPortal.withdraw` will consume. The caller's PXE must own enough notes under
    // `from` to cover `amount` - `_subtract_balance` will fail to find spendable notes
    // otherwise.
    #[external("private")]
    fn withdraw(from: AztecAddress, l1_recipient: EthAddress, amount: u128) {
        assert(from == self.msg_sender(), "caller must be sender");

        let portal = self.storage.portal_address.read();

        let change = self.internal._subtract_balance(from, amount, INITIAL_TRANSFER_CALL_MAX_NOTES);

        if change > 0 {
            deliver_note(
                self.context,
                self.storage.balances.at(from).insert(AssertedNote::create(self.context, change)),
            );
        }

        // Safety: Randomness is a prover-chosen value; uniqueness across exits in this tx is
        // structurally guaranteed by `next_randomness` advancing its index counter each call.
        let randomness = unsafe { next_randomness(self.context.this_address()) };

        let content_hash = get_withdraw_content_hash(l1_recipient, amount, randomness);
        self.context.message_portal(portal, content_hash);
        publish_withdrawal(self.context, content_hash, l1_recipient, amount, randomness);
    }

    #[external("private")]
    fn transfer_private_to_private(
        from: AztecAddress,
        to: AztecAddress,
        amount: u128,
        _nonce: Field,
    ) {
        _validate_from_private::<4>(self.context, from);
        assert(!from.eq(to), "no self-send");

        let change = self.internal._subtract_balance(from, amount, INITIAL_TRANSFER_CALL_MAX_NOTES);

        if change > 0 {
            deliver_note(
                self.context,
                self.storage.balances.at(from).insert(AssertedNote::create(self.context, change)),
            );
        }

        deliver_note(
            self.context,
            self.storage.balances.at(to).insert(AssertedNote::create(self.context, amount)),
        );

        // Offchain receipt for the recipient. Lets a receiver (e.g. an XMTP
        // peer) cross-check a signed transfer envelope against on-chain
        // state via `getPrivateEvents` after the tx mines.
        self.emit(TransferEvent { from, to, amount }).deliver_to(to, MessageDelivery.OFFCHAIN);
    }

    #[external("private")]
    fn mint_to_private(to: AztecAddress, amount: u128) {
        assert(self.msg_sender().eq(self.storage.minter.read()), "caller is not minter");
        deliver_note(
            self.context,
            self.storage.balances.at(to).insert(AssertedNote::create(self.context, amount)),
        );
    }

    #[external("public")]
    #[view]
    fn name() -> FieldCompressedString {
        self.storage.name.read()
    }

    #[external("public")]
    #[view]
    fn symbol() -> FieldCompressedString {
        self.storage.symbol.read()
    }

    #[external("public")]
    #[view]
    fn decimals() -> u8 {
        self.storage.decimals.read()
    }

    #[external("private")]
    fn publish_da() {
        // Safety: DA components are unconstrained.
        let tee_notes_payloads =
            unsafe { prepare_tee_notes_da_component_logs(self.context.this_address()) };
        for i in 0..tee_notes_payloads.max_len() {
            if i < tee_notes_payloads.len() {
                self.context.emit_private_log_vec_unsafe(
                    0, // We don't use note tags
                    tee_notes_payloads.get_unchecked(i),
                );
            }
        }
        // Safety: DA components are unconstrained.
        let required_nullifiers_payloads = unsafe {
            prepare_tee_required_nullifiers_da_component_logs(self.context.this_address())
        };
        for i in 0..required_nullifiers_payloads.max_len() {
            if i < required_nullifiers_payloads.len() {
                self.context.emit_private_log_vec_unsafe(
                    0, // We don't use note tags
                    required_nullifiers_payloads.get_unchecked(i),
                );
            }
        }
        // Safety: DA components are unconstrained.
        let exit_message_payloads = unsafe {
            prepare_tee_exit_message_hashes_da_component_logs(self.context.this_address())
        };

        for i in 0..exit_message_payloads.max_len() {
            if i < exit_message_payloads.len() {
                self.context.emit_private_log_vec_unsafe(
                    0, // We don't use note tags
                    exit_message_payloads.get_unchecked(i),
                );
            }
        }

        // Safety: DA components are unconstrained.
        let tee_metadata = unsafe {
            load_tee_metadata_da_capsule(
                self.context.this_address(),
                self.context.anchor_block_header,
            )
        };
        let mut tee_metadata_payload = BoundedVec::new();
        tee_metadata_payload.push(TEE_METADATA_DA_TAG);
        tee_metadata_payload.extend_from_array(tee_metadata.serialize());
        self.context.emit_private_log_vec_unsafe(
            0, // We don't use note tags
            tee_metadata_payload,
        );
    }

    #[external("private")]
    #[only_self]
    fn recurse_subtract_balance_internal(account: AztecAddress, amount: u128) -> u128 {
        self.internal._subtract_balance(account, amount, RECURSIVE_TRANSFER_CALL_MAX_NOTES)
    }

    #[contract_library_method]
    fn _validate_from_private<let N: u32>(context: &mut PrivateContext, from: AztecAddress) {
        let sender = context.maybe_msg_sender().unwrap();
        if (!from.eq(sender)) {
            assert_current_call_valid_authwit::<N>(context, from);
        }
    }

    #[internal("private")]
    fn _subtract_balance(account: AztecAddress, amount: u128, max_notes: u32) -> u128 {
        let mut subtracted: u128 = 0;
        let options = NoteGetterOptions::new().set_limit(max_notes);
        let confirmed_notes = self.storage.balances.at(account).get_notes(options);

        for i in 0..options.limit {
            if i < confirmed_notes.len() {
                let confirmed_note = confirmed_notes.get_unchecked(i);
                destroy_note(self.context, confirmed_note);
                // Safety: Offchain effects are by definition unconstrained.
                unsafe { emit_nullification_effect(self.context.this_address(), confirmed_note) };

                subtracted += confirmed_note.note.amount;
            }
        }
        if subtracted >= amount {
            subtracted - amount
        } else {
            assert(subtracted > 0, "Balance too low");
            self.call_self.recurse_subtract_balance_internal(account, amount - subtracted)
        }
    }

}
