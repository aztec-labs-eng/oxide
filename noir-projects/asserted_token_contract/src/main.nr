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
mod unclaimed;
mod utils;

#[aztec(::aztec::macros::AztecConfig::new().custom_message_handler(crate::delivery::note_handler))]
pub contract AssertedToken {
    use crate::{
        asserted_note::AssertedNote,
        da::{
            load_tee_metadata_da_capsule, prepare_tee_notes_da_component_logs,
            prepare_tee_required_nullifiers_da_component_logs,
            prepare_tee_withdrawal_message_hashes_da_component_logs, TEE_METADATA_DA_TAG,
        },
        delivery::deliver_note,
        effects::{emit_claim_effect, emit_nullification_effect},
        randomness::{next_randomness, store_randomness_index},
        unclaimed::{next_claimable_deposits, prune_claimed, StealthDepositNote, UnclaimedDeposit},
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
    global INITIAL_TRANSFER_CALL_MAX_DEPOSITS: u32 = 2;
    global RECURSIVE_TRANSFER_CALL_MAX_DEPOSITS: u32 = 8;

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
    }

    #[external("public")]
    #[initializer]
    fn constructor(portal_address: EthAddress, name: str<31>, symbol: str<31>, decimals: u8) {
        self.storage.portal_address.initialize(portal_address);
        self.storage.name.initialize(FieldCompressedString::from_string(name));
        self.storage.symbol.initialize(FieldCompressedString::from_string(symbol));
        self.storage.decimals.initialize(decimals);
        ContractInstanceRegistry::at(CONTRACT_INSTANCE_REGISTRY_CONTRACT_ADDRESS)
            .set_update_delay(
                60 * 60 * 24 * 365 * 10, // 10 years.
            )
            .call(self.context)
    }

    // Finish TEE/signer registration by consuming the corresponding message emitted by the portal and storing the TEE
    // id in public storage.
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
        prune_claimed(self.context.this_address(), owner);

        // Balance is sum of both notes and unclaimed deposits
        crate::balance::balance_of_with_offset(self.storage.balances.at(owner), 0)
            + crate::unclaimed::unclaimed_balance(self.context.this_address(), owner)
    }

    /// Verifies if a deposit is not spent and legitimate and stores it in capsule for later processing.
    #[external("utility")]
    unconstrained fn store_unclaimed_deposit(
        inbox_index: Field,
        amount: u128,
        recipient: AztecAddress,
        note: StealthDepositNote,
    ) {
        let portal = self.storage.portal_address.read();
        crate::unclaimed::store_unclaimed_deposit(
            self.context,
            portal,
            inbox_index,
            amount,
            recipient,
            note,
        );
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

    // Debits `amount` from `from`'s private balance and emits an L2 -> L1 message the
    // L1 `TEEPortal.withdraw` will consume. `processor_tip` and `prover_tip` are user-funded
    // amounts the L1 portal deducts from `amount` at settlement to pay the withdrawal
    // processor and prover; the recipient receives `amount - processor_tip - prover_tip`.
    // The caller's PXE must own enough notes under `from` to cover `amount` -
    // `_subtract_balance` will fail to find spendable notes otherwise.
    #[external("private")]
    fn withdraw(
        from: AztecAddress,
        l1_recipient: EthAddress,
        amount: u128,
        processor_tip: u128,
        prover_tip: u128,
    ) {
        assert(from == self.msg_sender(), "caller must be sender");
        // The L1 portal transfers `amount - processor_tip - prover_tip` to the recipient and
        // reverts on underflow, so a tipped withdrawal that violates this bound can never
        // finalise: the user would burn their notes for a stuck message. Reject up front.
        assert(processor_tip + prover_tip <= amount, "tips exceed amount");

        let portal = self.storage.portal_address.read();

        // Safety: capsule writes are by-definition unconstrained.
        unsafe { prune_claimed(self.context.this_address(), from) };

        let change = self.internal._subtract_balance(
            from,
            amount,
            INITIAL_TRANSFER_CALL_MAX_NOTES,
            INITIAL_TRANSFER_CALL_MAX_DEPOSITS,
            0,
        );

        if change > 0 {
            deliver_note(
                self.context,
                self.storage.balances.at(from).insert(AssertedNote::create(self.context, change)),
            );
        }

        // Safety: Randomness is a prover-chosen value; uniqueness across withdrawals in this tx is
        // structurally guaranteed by `next_randomness` advancing its index counter each call.
        let randomness = unsafe { next_randomness(self.context.this_address()) };

        let content_hash =
            get_withdraw_content_hash(l1_recipient, amount, processor_tip, prover_tip, randomness);
        self.context.message_portal(portal, content_hash);
        publish_withdrawal(
            self.context,
            content_hash,
            l1_recipient,
            amount,
            processor_tip,
            prover_tip,
            randomness,
        );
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

        // Safety: capsule writes are by-definition unconstrained.
        unsafe { prune_claimed(self.context.this_address(), from) };

        let change = self.internal._subtract_balance(
            from,
            amount,
            INITIAL_TRANSFER_CALL_MAX_NOTES,
            INITIAL_TRANSFER_CALL_MAX_DEPOSITS,
            0,
        );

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

        // Emit an onchain event to the recipient for discovery
        self.emit(TransferEvent { from, to, amount }).deliver_to(
            to,
            MessageDelivery.ONCHAIN_UNCONSTRAINED,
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
        let withdrawal_message_payloads = unsafe {
            prepare_tee_withdrawal_message_hashes_da_component_logs(self.context.this_address())
        };

        for i in 0..withdrawal_message_payloads.max_len() {
            if i < withdrawal_message_payloads.len() {
                self.context.emit_private_log_vec_unsafe(
                    0, // We don't use note tags
                    withdrawal_message_payloads.get_unchecked(i),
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
    fn recurse_subtract_balance_internal(
        account: AztecAddress,
        amount: u128,
        deposits_offset: u32,
    ) -> u128 {
        self.internal._subtract_balance(
            account,
            amount,
            RECURSIVE_TRANSFER_CALL_MAX_NOTES,
            RECURSIVE_TRANSFER_CALL_MAX_DEPOSITS,
            deposits_offset,
        )
    }

    #[contract_library_method]
    fn _validate_from_private<let N: u32>(context: &mut PrivateContext, from: AztecAddress) {
        let sender = context.maybe_msg_sender().unwrap();
        if (!from.eq(sender)) {
            assert_current_call_valid_authwit::<N>(context, from);
        }
    }

    /// Spends notes and deposits until `amount` is reached and returns change amount that is to be credited to the
    /// `account` as a note by the calling function. We pass in `deposits_offset`, as unlike for notes, we don't have
    /// a native PXE infrastructure for deposits that would nicely track which deposits were already nullified.
    #[internal("private")]
    fn _subtract_balance(
        account: AztecAddress,
        amount: u128,
        max_notes: u32,
        max_deposits: u32,
        deposits_offset: u32,
    ) -> u128 {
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

        let portal = self.storage.portal_address.read();
        let missing = if subtracted < amount {
            amount - subtracted
        } else {
            0
        };
        // Safety: `UnclaimedDeposit`s serve only as an unconstrained hint.
        let deposits: BoundedVec<UnclaimedDeposit, RECURSIVE_TRANSFER_CALL_MAX_DEPOSITS> = unsafe {
            next_claimable_deposits(
                self.context.this_address(),
                account,
                deposits_offset,
                missing,
                max_deposits,
            )
        };
        for i in 0..max_deposits {
            if i < deposits.len() {
                let deposit = deposits.get_unchecked(i);
                let content_hash =
                    get_claim_content_hash(deposit.note.message_secret, account, deposit.amount);
                self.context.consume_l1_to_l2_message(
                    content_hash,
                    CONSTANT_SECRET,
                    portal,
                    deposit.inbox_index,
                );
                // Safety: Offchain effects are by definition unconstrained.
                unsafe {
                    emit_claim_effect(
                        account,
                        deposit.amount,
                        deposit.note.message_secret,
                        deposit.inbox_index,
                        deposit.message_hash,
                    )
                };

                subtracted += deposit.amount;
            }
        }

        if subtracted >= amount {
            subtracted - amount
        } else {
            assert(subtracted > 0, "Balance too low");
            let deposits_consumed = if deposits.len() > max_deposits {
                max_deposits
            } else {
                deposits.len()
            };
            self.call_self.recurse_subtract_balance_internal(
                account,
                amount - subtracted,
                deposits_offset + deposits_consumed,
            )
        }
    }

}
