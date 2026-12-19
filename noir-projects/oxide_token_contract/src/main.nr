use aztec::macros::aztec;

mod k1_verify;
mod attested_operation;
mod operation_plan;
mod randomness;
mod recovery;
mod asserted_note;
mod hardened_note;
mod grouped_validation;
mod effects;
mod validation;
mod delivery;
mod immutables;
mod da;
mod balance;
mod consume_deposit_message;
mod strict_mode;
mod deposits;
mod utils;
mod test;

/// A token that implements oxide-relevant functionality and that works only with private state (no public balances).
#[aztec(
    ::aztec::macros::AztecConfig::new().custom_message_handler(crate::delivery::note_handler).custom_sync_state(
        crate::delivery::sync_state_batched,
    ),
)]
pub contract OxideToken {
    use crate::{
        asserted_note::AssertedNote,
        attested_operation::{
            assert_effect_signature, issuance_nullifier, load_attestation, OperationIntent, OperationManifest,
            publish_manifest,
        },
        balance::preprocess_notes_min_sum,
        consume_deposit_message::consume_deposit_message,
        da::{
            load_tee_metadata_da_capsule, prepare_tee_notes_da_component_logs,
            prepare_tee_required_nullifiers_da_component_logs, prepare_tee_withdrawal_message_hashes_da_component_logs,
        },
        delivery::{deliver_change_note, deliver_change_note_with, deliver_note, deliver_note_with},
        deposits::next_deposits,
        effects::{emit_deposit_effect, emit_nullification_effect, emit_withdrawal_effect},
        hardened_note::HardenedNote,
        immutables::{get_immutables, OxideTokenImmutables},
        randomness::next_randomness,
        recovery::{get_recovery_chunk, get_recovery_chunk_count, next_recovery_chunks_slot},
    };
    use aztec::{
        keys::getters::get_public_keys,
        macros::{events::event, functions::{authorize_once, external, internal, only_self, view}, storage::storage},
        messages::{delivery::MessageDelivery, logs::event::MAX_EVENT_SERIALIZED_LEN},
        note::{
            lifecycle::destroy_note,
            note_getter_options::{NoteGetterOptions, NoteStatus, SortOrder},
            note_interface::NoteProperties,
        },
        protocol::{
            address::{AztecAddress, EthAddress},
            constants::CONTRACT_INSTANCE_REGISTRY_CONTRACT_ADDRESS,
            traits::Serialize,
        },
        state_vars::{Owned, PrivateSet, StateVariable},
    };
    use contract_instance_registry::ContractInstanceRegistry;
    use oxide_lib::constants::{
        TEE_METADATA_DA_TAG, TEE_NOTES_DA_TAG, TEE_REQUIRED_NULLIFIERS_DA_TAG, TEE_WITHDRAWAL_MESSAGE_HASHES_DA_TAG,
        TOKEN_UPDATE_DELAY,
    };
    use oxide_token_lib::content_hash::get_withdraw_content_hash;

    use aztec::note::{note_interface::NoteHash, utils::compute_confirmed_note_hash_for_nullification};
    use aztec::protocol::{
        hash::{compute_l2_to_l1_message_hash, compute_siloed_note_hash, compute_siloed_nullifier},
        messaging::l2_to_l1_message::L2ToL1Message,
        side_effect::Scoped,
        traits::Hash,
    };
    use oxide_token_lib::deposit_message_hashing::{compute_deposit_message_hash, compute_deposit_message_nullifier};
    global INITIAL_TRANSFER_CALL_MAX_NOTES: u32 = 2;
    global RECURSIVE_TRANSFER_CALL_MAX_NOTES: u32 = 8;
    global INITIAL_TRANSFER_CALL_MAX_DEPOSITS: u32 = 2;
    global RECURSIVE_TRANSFER_CALL_MAX_DEPOSITS: u32 = 8;

    pub global TRANSFER_META_LEN: u32 = MAX_EVENT_SERIALIZED_LEN - 3;

    #[event]
    pub struct Transfer {
        pub from: AztecAddress,
        pub to: AztecAddress,
        pub amount: u128,
        /// Blob of data passed through unparsed; its format is an app concern. Sized to fill the
        /// event to the private-event capacity, so it costs no extra DA.
        pub meta: [Field; TRANSFER_META_LEN],
    }

    /// One chunk of withdrawal recovery data. The application defines the content format.
    #[event]
    pub struct WithdrawalRecoveryChunk {
        pub fields: [Field; MAX_EVENT_SERIALIZED_LEN],
    }

    /// Minimum amount of info the recipient needs to find a SIPA and the corresponding deposit.
    #[event]
    pub struct SIPA {
        pub shared_secret_salt: Field,
        pub resweepable: bool,
        pub intent_hash_hi: u128,
        pub intent_hash_lo: u128,
    }

    #[storage]
    struct Storage<Context> {
        balances: Owned<PrivateSet<AssertedNote, Context>, Context>,
        hardened_balances: Owned<PrivateSet<HardenedNote, Context>, Context>,
    }

    /// Stores this token's immutables in a capsule.
    ///
    /// The call is rejected if the token's address does not commit to the values.
    #[external("utility")]
    unconstrained fn store_immutables(immutables: OxideTokenImmutables) {
        crate::immutables::store_immutables(self.address, immutables);
    }

    /// Returns the largest amount one `transfer` or `withdraw` moves: the portal's `TX_AMOUNT_CAP`.
    #[external("private")]
    #[view]
    fn get_tx_amount_cap() -> u128 {
        get_immutables(self.address).max_note_amount
    }

    /// Sets this token's class-update delay to ~infinity.
    ///
    /// A compromised kernel could forge `msg.sender` and schedule an update of this token's class, which would grief
    /// every user. After this call, a new update takes ~infinity to take effect.
    ///
    /// The token must be locked before it is safe to use. The token is meant to be counterfactual, so it has no
    /// constructor, and the lock is a separate function.
    #[external("private")]
    fn lock_update_delay() {
        ContractInstanceRegistry::at(CONTRACT_INSTANCE_REGISTRY_CONTRACT_ADDRESS)
            .set_update_delay(TOKEN_UPDATE_DELAY)
            .enqueue(self.context)
    }

    #[authorize_once("from", "authwit_nonce")]
    #[external("private")]
    fn transfer(
        from: AztecAddress,
        to: AztecAddress,
        amount: u128,
        meta: [Field; TRANSFER_META_LEN],
        authwit_nonce: Field,
    ) {
        let immutables = get_immutables(self.address);
        // No note exceeds the max note amount, which equals the per-tx cap, so every note can exit on L1.
        assert(amount <= immutables.max_note_amount, "amount exceeds max note amount");

        let change = self.internal._subtract_balance(
            from,
            amount,
            INITIAL_TRANSFER_CALL_MAX_NOTES,
            INITIAL_TRANSFER_CALL_MAX_DEPOSITS,
            immutables,
        );

        // Also when the change is 0, so that an exact spend creates the same number of notes as all other spends.
        deliver_change_note(
            self.context,
            self.storage.balances.at(from).insert(AssertedNote::create(self.context, change)),
        );

        deliver_note(
            self.context,
            self.storage.balances.at(to).insert(AssertedNote::create(self.context, amount)),
        );

        let event_msg = self.emit(Transfer { from, to, amount, meta });
        event_msg.deliver_to(to, MessageDelivery::onchain_unconstrained());
        event_msg.deliver_to(from, MessageDelivery::onchain_unconstrained());
    }

    /// Transfers like `transfer`, but delivers both new notes with constrained delivery.
    ///
    /// An account whose transactions another party proves calls this variant. In `transfer`, the prover can omit or
    /// garble a note message, so the owner of the change note or the recipient cannot find the note. Here the circuit
    /// constrains the encryption and the tag of both note messages.
    ///
    /// Constrained delivery needs a handshake for each `(tag sender, note owner)` pair, also when the tag sender owns
    /// the note. The wallet resolves a send to one of its own accounts to an address-derived secret, which constrained
    /// delivery rejects, so this function uses a non-interactive handshake.
    ///
    /// Each constrained send emits a sequence nullifier for its pair. Two transactions on the same pair built on the
    /// same state emit the same nullifier, so only one of them can be included.
    #[authorize_once("from", "authwit_nonce")]
    #[external("private")]
    fn transfer_constrained(
        from: AztecAddress,
        to: AztecAddress,
        amount: u128,
        meta: [Field; TRANSFER_META_LEN],
        authwit_nonce: Field,
    ) {
        let immutables = get_immutables(self.address);
        assert(amount <= immutables.max_note_amount, "amount exceeds max note amount");

        let change = self.internal._subtract_balance(
            from,
            amount,
            INITIAL_TRANSFER_CALL_MAX_NOTES,
            INITIAL_TRANSFER_CALL_MAX_DEPOSITS,
            immutables,
        );

        deliver_change_note_with(
            self.context,
            self.storage.balances.at(from).insert(AssertedNote::create(self.context, change)),
            MessageDelivery::onchain_constrained().via_non_interactive_handshake(),
        );

        deliver_note_with(
            self.context,
            self.storage.balances.at(to).insert(AssertedNote::create(self.context, amount)),
            MessageDelivery::onchain_constrained().via_non_interactive_handshake(),
        );

        let event_msg = self.emit(Transfer { from, to, amount, meta });
        event_msg.deliver_to(to, MessageDelivery::onchain_unconstrained());
        event_msg.deliver_to(from, MessageDelivery::onchain_unconstrained());
    }

    #[external("utility")]
    unconstrained fn prepare_attested_operation(
        intent: OperationIntent,
        output_randomness: [Field; 2],
        withdrawal_randomness: Field,
    ) -> aztec::protocol::abis::block_header::BlockHeader {
        crate::operation_plan::prepare(
            self.context,
            intent,
            output_randomness,
            withdrawal_randomness,
        );
        self.context.block_header()
    }

    #[authorize_once("from", "authwit_nonce")]
    #[external("private")]
    fn execute_attested_operation(
        from: AztecAddress,
        to: AztecAddress,
        amount: u128,
        withdraw: bool,
        executor: EthAddress,
        user_payload_hash: Field,
        prover_tip: u128,
        authwit_nonce: Field,
    ) {
        let immutables = get_immutables(self.address);
        assert(self.context.in_revertible_phase(), "attested operation requires revertible phase");
        let intent = OperationIntent { from, to, amount, withdraw, executor, user_payload_hash, prover_tip };
        intent.validate(immutables.max_note_amount);
        // Safety: All attestation fields are constrained against actual effects below.
        let attestation = unsafe { load_attestation(self.address, intent) };
        let anchor_hash = self.context.get_anchor_block_header().hash();
        assert_eq(attestation.metadata().anchor_block_hash, anchor_hash, "operation anchor mismatch");
        crate::validation::assert_signer_registration(
            self.context,
            attestation.metadata(),
            immutables.tee_registry,
        );

        let mut manifest = OperationManifest {
            version: 1,
            anchor_hash,
            token: self.address,
            portal: immutables.portal,
            registry: immutables.tee_registry,
            input_nullifiers: BoundedVec::new(),
            output_commitments: BoundedVec::new(),
            withdrawal_hashes: BoundedVec::new(),
        };
        let mut total: u128 = 0;
        let options = NoteGetterOptions::with_preprocessor(crate::hardened_note::preprocess_notes_min_sum, amount)
            .sort(HardenedNote::properties().amount, SortOrder.DESC)
            .set_limit(2);
        let notes = self.storage.hardened_balances.at(from).get_notes(options);
        for i in 0..2 {
            if i < notes.len() {
                let note = notes.get_unchecked(i);
                assert(note.metadata.is_settled(), "pending operation input");
                let inner_nullifier = note.note.compute_nullifier(
                    self.context,
                    from,
                    compute_confirmed_note_hash_for_nullification(note),
                );
                manifest.input_nullifiers.push(compute_siloed_nullifier(self.address, inner_nullifier));
                total += note.note.amount;
                destroy_note(self.context, note);
                // Safety: The collector receives input evidence. It cannot change circuit effects.
                unsafe { crate::hardened_note::emit_nullification_effect(self.address, note) };
            }
        }
        let missing = if total < amount { amount - total } else { 0 };
        let options = NoteGetterOptions::with_preprocessor(preprocess_notes_min_sum, missing)
            .sort(AssertedNote::properties().amount, SortOrder.DESC)
            .set_limit(2);
        let legacy = self.storage.balances.at(from).get_notes(options);
        assert(notes.len() + legacy.len() <= 2, "too many operation note inputs");
        for i in 0..2 {
            if i < legacy.len() {
                let note = legacy.get_unchecked(i);
                assert(note.metadata.is_settled(), "pending operation input");
                let inner_nullifier = note.note.compute_nullifier(
                    self.context,
                    from,
                    compute_confirmed_note_hash_for_nullification(note),
                );
                manifest.input_nullifiers.push(compute_siloed_nullifier(self.address, inner_nullifier));
                total += note.note.amount;
                destroy_note(self.context, note);
                // Safety: The collector receives input evidence. It cannot change circuit effects.
                unsafe { emit_nullification_effect(self.address, note) };
            }
        }
        let missing = if total < amount { amount - total } else { 0 };
        // Safety: Deposits are hints. Membership and nullifiers are checked by consume_deposit_message.
        let deposits = unsafe { next_deposits(self.address, from, missing, 2) };
        let nhk_app = self.context.request_nhk_app(get_public_keys(from).npk_m_hash);
        for i in 0..2 {
            if i < deposits.len() {
                let deposit = deposits.get_unchecked(i);
                let message_hash = compute_deposit_message_hash(
                    immutables.portal,
                    self.context.chain_id(),
                    self.address,
                    self.context.version(),
                    deposit.shared_secret_salt,
                    from,
                    deposit.amount,
                    deposit.inbox_index,
                );
                consume_deposit_message(
                    self.context,
                    immutables.portal,
                    deposit.shared_secret_salt,
                    from,
                    deposit.amount,
                    deposit.inbox_index,
                    nhk_app,
                );
                manifest.input_nullifiers.push(compute_siloed_nullifier(
                    self.address,
                    compute_deposit_message_nullifier(message_hash, nhk_app),
                ));
                total += deposit.amount;
                // Safety: The collector receives the deposit checked above.
                unsafe {
                    emit_deposit_effect(
                        from,
                        deposit.amount,
                        deposit.shared_secret_salt,
                        deposit.inbox_index,
                        message_hash,
                    )
                };
            }
        }
        assert(total >= amount, "bounded operation balance too low");
        let change = total - amount;
        assert(change <= immutables.max_note_amount, "change exceeds max note amount");
        let slot = self.storage.hardened_balances.get_storage_slot();
        let mut owners = [to, from];
        let mut amounts = [amount, change];
        let mut output_count = 0;
        for i in 0..2 {
            if ((i == 0) & !withdraw) | ((i == 1) & (change > 0)) {
                owners[output_count] = if i == 0 { to } else { from };
                amounts[output_count] = if i == 0 { amount } else { change };
                let commitment = oxide_token_lib::note::compute_inner_note_hash(
                    amounts[output_count],
                    owners[output_count],
                    slot,
                    attestation.output_randomness[output_count],
                );
                manifest.output_commitments.push(compute_siloed_note_hash(self.address, commitment));
                output_count += 1;
            }
        }
        let content = get_withdraw_content_hash(
            executor,
            user_payload_hash,
            amount,
            prover_tip,
            attestation.withdrawal_randomness,
        );
        if withdraw {
            manifest.withdrawal_hashes.push(compute_l2_to_l1_message_hash(
                Scoped::new(
                    L2ToL1Message { recipient: immutables.portal, content },
                    self.address,
                ),
                self.context.version(),
                self.context.chain_id(),
            ));
        }
        let digest = manifest.digest();
        for i in 0..2 {
            if i < output_count {
                let commitment = manifest.output_commitments.get_unchecked(i);
                assert_effect_signature(
                    attestation.metadata(),
                    attestation.output_signatures[i],
                    digest,
                    0,
                    i,
                    commitment,
                );
                self.context.push_nullifier_unsafe(issuance_nullifier(commitment));
                let note = HardenedNote {
                    amount: amounts[i],
                    randomness: attestation.output_randomness[i],
                    signature: attestation.output_signatures[i],
                    manifest_digest: digest,
                    output_index: i,
                };
                crate::delivery::deliver_hardened_note(
                    self.context,
                    self.storage.hardened_balances.at(owners[i]).insert(note),
                );
            }
        }
        if withdraw {
            assert_effect_signature(
                attestation.metadata(),
                attestation.withdrawal_signature,
                digest,
                1,
                0,
                manifest.withdrawal_hashes.get_unchecked(0),
            );
            self.context.message_portal(immutables.portal, content);
            // Safety: Offchain effects describe the constrained withdrawal.
            unsafe {
                emit_withdrawal_effect(
                    executor,
                    user_payload_hash,
                    amount,
                    prover_tip,
                    attestation.withdrawal_randomness,
                )
            };
            // Safety: Recovery data is an owner hint. The withdrawal hash above fixes the effect.
            let recovery_chunks_slot = unsafe { next_recovery_chunks_slot() };
            self.internal._emit_withdrawal_recovery_chunks(from, recovery_chunks_slot, 0);
        }
        publish_manifest(self.context, manifest, attestation.metadata());
    }

    /// Withdraws `amount` from `from`'s private balance.
    ///
    /// # On recovery
    /// The withdrawal owner must be able to recover the withdrawal from onchain data alone: to finalize it if relayers
    /// fail to do so, and to rebuild the activity history for UI purposes when a wallet is restored just from its keys.
    ///
    /// `withdraw` emits the first recovery chunk, and if needed, calls `emit_withdrawal_recovery_chunk` that
    /// recursively emits the rest of the chunks. The chunks come in capsules, not in arguments, so that an authwit for
    /// this call can be signed before the TEE signs (see `recovery.nr`).
    #[authorize_once("from", "authwit_nonce")]
    #[external("private")]
    fn withdraw(
        from: AztecAddress,
        executor: EthAddress,
        user_payload_hash: Field,
        amount: u128,
        prover_tip: u128,
        authwit_nonce: Field,
    ) {
        assert(executor != EthAddress::zero(), "withdraw executor zero");
        assert(prover_tip <= amount, "prover tip exceeds amount");
        let immutables = get_immutables(self.address);
        assert(amount <= immutables.max_note_amount, "amount exceeds max note amount");

        let portal = immutables.portal;

        let change = self.internal._subtract_balance(
            from,
            amount,
            INITIAL_TRANSFER_CALL_MAX_NOTES,
            INITIAL_TRANSFER_CALL_MAX_DEPOSITS,
            immutables,
        );

        // Also when the change is 0. See `transfer`.
        deliver_change_note(
            self.context,
            self.storage.balances.at(from).insert(AssertedNote::create(self.context, change)),
        );

        // Safety: Randomness only keeps this withdrawal's message distinct from the others in this tx. A malicious
        // prover that repeats it produces duplicate messages, which result as a single withdrawal and causes no issues
        // to a recipient.
        let randomness = unsafe { next_randomness(self.context.this_address()) };

        let content_hash = get_withdraw_content_hash(executor, user_payload_hash, amount, prover_tip, randomness);
        self.context.message_portal(portal, content_hash);
        // Safety: Offchain effects are by definition unconstrained.
        unsafe { emit_withdrawal_effect(executor, user_payload_hash, amount, prover_tip, randomness) };

        // Safety: Recovery data is a hint for the owner. Nothing onchain reads it.
        let recovery_chunks_slot = unsafe { next_recovery_chunks_slot() };
        self.internal._emit_withdrawal_recovery_chunks(from, recovery_chunks_slot, 0);
    }

    #[external("private")]
    #[only_self]
    fn emit_withdrawal_recovery_chunk(from: AztecAddress, recovery_chunks_slot: Field, index: u32) {
        self.internal._emit_withdrawal_recovery_chunks(from, recovery_chunks_slot, index);
    }

    /// Emits nullification effects for one page of `owner`'s notes from `offset`.
    /// Used for the frozen-notes refund.
    /// Includes locally nullified notes (they might be spent after freeze in case of soundness bug).
    #[external("private")]
    fn enumerate_owned_notes(owner: AztecAddress, offset: u32) {
        let options = NoteGetterOptions::new().set_status(NoteStatus.ACTIVE_OR_NULLIFIED).set_offset(offset);
        let notes = self.storage.balances.at(owner).get_notes(options);

        for i in 0..options.limit {
            if i < notes.len() {
                // Safety: Offchain effects are by definition unconstrained.
                unsafe { emit_nullification_effect(self.context.this_address(), notes.get_unchecked(i)) };
            }
        }
    }

    #[external("private")]
    fn enumerate_owned_hardened_notes(owner: AztecAddress, offset: u32) {
        let options = NoteGetterOptions::new().set_status(NoteStatus.ACTIVE_OR_NULLIFIED).set_offset(offset);
        let notes = self.storage.hardened_balances.at(owner).get_notes(options);
        for i in 0..options.limit {
            if i < notes.len() {
                let note = notes.get_unchecked(i);
                assert(note.metadata.is_settled(), "pending refund inventory note");
                // Safety: Enumeration reports inventory. It does not authorize a refund.
                unsafe { crate::hardened_note::emit_nullification_effect(self.address, note) };
            }
        }
    }

    #[external("utility")]
    unconstrained fn hardened_balance_of(owner: AztecAddress) -> u128 {
        crate::hardened_note::balance_of_with_offset(self.storage.hardened_balances.at(owner), 0)
    }

    /// Notifies recipient of a SIPA and the corresponding deposit.
    ///
    /// Called by the resolver when he resolves a SIPA.
    #[external("private")]
    fn notify_sipa_recipient(
        recipient: AztecAddress,
        shared_secret_salt: Field,
        resweepable: bool,
        intent_hash_hi: u128,
        intent_hash_lo: u128,
    ) {
        self.emit(SIPA { shared_secret_salt, resweepable, intent_hash_hi, intent_hash_lo }).deliver_to(
            recipient,
            MessageDelivery::onchain_unconstrained(),
        );
    }

    #[external("private")]
    fn publish_da() {
        // Safety: DA components are unconstrained.
        let tee_notes_payloads = unsafe { prepare_tee_notes_da_component_logs(self.context.this_address()) };
        for i in 0..tee_notes_payloads.max_len() {
            if i < tee_notes_payloads.len() {
                self.context.emit_private_log_unsafe(TEE_NOTES_DA_TAG, tee_notes_payloads.get_unchecked(i));
            }
        }
        // Safety: DA components are unconstrained.
        let required_nullifiers_payloads =
            unsafe { prepare_tee_required_nullifiers_da_component_logs(self.context.this_address()) };
        for i in 0..required_nullifiers_payloads.max_len() {
            if i < required_nullifiers_payloads.len() {
                self.context.emit_private_log_unsafe(
                    TEE_REQUIRED_NULLIFIERS_DA_TAG,
                    required_nullifiers_payloads.get_unchecked(i),
                );
            }
        }
        // Safety: DA components are unconstrained.
        let withdrawal_message_payloads =
            unsafe { prepare_tee_withdrawal_message_hashes_da_component_logs(self.context.this_address()) };

        for i in 0..withdrawal_message_payloads.max_len() {
            if i < withdrawal_message_payloads.len() {
                self.context.emit_private_log_unsafe(
                    TEE_WITHDRAWAL_MESSAGE_HASHES_DA_TAG,
                    withdrawal_message_payloads.get_unchecked(i),
                );
            }
        }

        // Safety: DA components are unconstrained.
        let tee_metadata = unsafe {
            load_tee_metadata_da_capsule(
                self.context.this_address(),
                self.context.get_anchor_block_header(),
            )
        };
        let mut tee_metadata_payload = BoundedVec::new();
        tee_metadata_payload.extend_from_array(tee_metadata.serialize());
        self.context.emit_private_log_unsafe(TEE_METADATA_DA_TAG, tee_metadata_payload);
    }

    #[external("private")]
    #[only_self]
    fn recurse_subtract_balance_internal(
        account: AztecAddress,
        amount: u128,
        immutables: OxideTokenImmutables,
    ) -> u128 {
        self.internal._subtract_balance(
            account,
            amount,
            RECURSIVE_TRANSFER_CALL_MAX_NOTES,
            RECURSIVE_TRANSFER_CALL_MAX_DEPOSITS,
            immutables,
        )
    }

    /// Emits the recovery chunks at capsule array at `recovery_chunks_slot` starting at `index`.
    #[internal("private")]
    fn _emit_withdrawal_recovery_chunks(from: AztecAddress, recovery_chunks_slot: Field, index: u32) {
        // Safety: Recovery data, which includes the number of chunks, is a hint for the owner. Nothing onchain reads it.
        let (recovery_chunk, chunk_count) = unsafe {
            (
                get_recovery_chunk(self.address, recovery_chunks_slot, index),
                get_recovery_chunk_count(self.address, recovery_chunks_slot),
            )
        };
        // Tags with `from` as the sender, so that `from` alone can find the event, also when another account sent the
        // transaction.
        self.emit(WithdrawalRecoveryChunk { fields: recovery_chunk }).deliver_to(
            from,
            MessageDelivery::onchain_unconstrained().with_sender(from),
        );
        if index + 1 < chunk_count {
            self.call_self.emit_withdrawal_recovery_chunk(from, recovery_chunks_slot, index + 1);
        }
    }

    /// Spends notes and deposits until `amount` is reached and returns change amount that is to be credited to the
    /// `account` as a note by the calling function.
    #[internal("private")]
    fn _subtract_balance(
        account: AztecAddress,
        amount: u128,
        max_notes: u32,
        max_deposits: u32,
        immutables: OxideTokenImmutables,
    ) -> u128 {
        let mut subtracted: u128 = 0;
        // Select only enough notes to cover `amount` so change stays below the max note amount.
        let options = NoteGetterOptions::with_preprocessor(preprocess_notes_min_sum, amount)
            .sort(AssertedNote::properties().amount, SortOrder.DESC)
            .set_limit(max_notes);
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

        let portal = immutables.portal;

        // We are tracking missing here and getting only the lowest number of necessary deposits for it as due to
        // per-withdrawal caps that are likely to get implemented we want to minimize the size of the resulting change
        // note.
        // TODO(GK-592): If withdrawal cap is abandoned then drop this.
        let missing = if subtracted < amount {
            amount - subtracted
        } else {
            0
        };
        // Safety: `Deposit`s serve only as an unconstrained hint.
        let deposits = unsafe { next_deposits(self.context.this_address(), account, missing, max_deposits) };

        let nhk_app = self.context.request_nhk_app(get_public_keys(account).npk_m_hash);
        for i in 0..max_deposits {
            if i < deposits.len() {
                let deposit = deposits.get_unchecked(i);
                consume_deposit_message(
                    self.context,
                    portal,
                    deposit.shared_secret_salt,
                    account,
                    deposit.amount,
                    deposit.inbox_index,
                    nhk_app,
                );
                // Safety: Offchain effects are by definition unconstrained.
                unsafe {
                    emit_deposit_effect(
                        account,
                        deposit.amount,
                        deposit.shared_secret_salt,
                        deposit.inbox_index,
                        deposit.message_hash,
                    )
                };

                subtracted += deposit.amount;
            }
        }

        if subtracted >= amount {
            let change = subtracted - amount;
            // Preprocessor is unconstrained; this is the hard guarantee that change above the max note amount is never
            // created.
            assert(change <= immutables.max_note_amount, "change exceeds max note amount");
            change
        } else {
            assert(subtracted > 0, "Balance too low");
            self.call_self.recurse_subtract_balance_internal(account, amount - subtracted, immutables)
        }
    }

    /// Verifies if a deposit is legitimate and stores it for later processing.
    #[external("utility")]
    unconstrained fn store_deposit(
        inbox_index: Field,
        amount: u128,
        recipient: AztecAddress,
        shared_secret_salt: Field,
    ) {
        let portal = get_immutables(self.address).portal;
        crate::deposits::store_deposit(
            self.context,
            portal,
            inbox_index,
            amount,
            recipient,
            shared_secret_salt,
        );
    }

    #[external("utility")]
    unconstrained fn balance_of(owner: AztecAddress) -> u128 {
        // Balance is sum of both notes and unspent deposits
        crate::balance::balance_of_with_offset(self.storage.balances.at(owner), 0)
            + crate::deposits::balance(self.context.this_address(), owner)
    }
}
