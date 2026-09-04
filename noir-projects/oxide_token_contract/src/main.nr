use aztec::macros::aztec;

mod k1_verify;
mod randomness;
mod asserted_note;
mod effects;
mod validation;
mod delivery;
mod da;
mod balance;
mod consume_deposit_message;
mod withdrawal;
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
        balance::preprocess_notes_min_sum,
        consume_deposit_message::consume_deposit_message,
        da::{
            load_tee_metadata_da_capsule, prepare_tee_notes_da_component_logs,
            prepare_tee_required_nullifiers_da_component_logs, prepare_tee_withdrawal_message_hashes_da_component_logs,
        },
        delivery::deliver_note,
        deposits::next_deposits,
        effects::{emit_deposit_effect, emit_nullification_effect},
        randomness::next_randomness,
        utils::registry_handshake_secret,
        withdrawal::publish_withdrawal,
    };
    use aztec::{
        keys::getters::get_public_keys,
        macros::{
            events::event,
            functions::{authorize_once, external, initializer, internal, only_self, view},
            storage::storage,
        },
        messages::{delivery::MessageDelivery, logs::event::MAX_EVENT_SERIALIZED_LEN},
        note::{
            lifecycle::destroy_note,
            note_getter_options::{NoteGetterOptions, NoteStatus, SortOrder},
            note_interface::NoteProperties,
        },
        oracle::capsules,
        protocol::{
            address::{AztecAddress, EthAddress},
            constants::CONTRACT_INSTANCE_REGISTRY_CONTRACT_ADDRESS,
            hash::{poseidon2_hash, sha256_to_field},
            traits::Serialize,
        },
        state_vars::{Map, Owned, PrivateSet, PublicImmutable, PublicMutable},
    };
    use compressed_string::FieldCompressedString;
    use contract_instance_registry::ContractInstanceRegistry;
    use oxide_lib::constants::{
        PORTAL_CONSTANT_SECRET, TEE_METADATA_DA_TAG, TEE_NOTES_DA_TAG, TEE_REQUIRED_NULLIFIERS_DA_TAG,
        TEE_WITHDRAWAL_MESSAGE_HASHES_DA_TAG, TX_AMOUNT_CAP,
    };
    use oxide_token_lib::content_hash::{get_register_signer_content_hash, get_withdraw_content_hash};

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

    /// Emitted to the sender inside every transfer to a counterparty the standard registry holds no handshake with:
    /// once, on first contact, for a recipient the wallet handshakes with (the first message to `to` establishes it),
    /// and every time for one the wallet never handshakes with (one of its own accounts, which it reaches by an
    /// address-derived secret instead, or an address that is not on the curve). It is how a wallet rebuilt from its
    /// keys alone finds the transfers it sent: the event's own transaction is one, and where the registry does hold a
    /// handshake with `to`, the wallet can ask for the pair's secret (see `handshake_secret`) and find the later
    /// transfers to `to` by tag. What each of those transfers carried is a second question, answered by the
    /// transfer-key nonce below.
    #[event]
    pub struct FirstContact {
        pub to: AztecAddress,
    }

    /// Where the wallet puts the transfer-key nonce for `transfer` to publish. See the emission in `transfer` for
    /// what the nonce is for.
    pub global OXIDE_TOKEN_TRANSFER_KEY_NONCE_SLOT: Field =
        sha256_to_field("OXIDE_TOKEN::TRANSFER_KEY_NONCE".as_bytes());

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

    #[authorize_once("from", "authwit_nonce")]
    #[external("private")]
    fn transfer(
        from: AztecAddress,
        to: AztecAddress,
        amount: u128,
        meta: [Field; TRANSFER_META_LEN],
        authwit_nonce: Field,
    ) {
        // Given that we have the same per tx cap on deposit then by capping the transfer amount to the per-tx cap here
        // we guarantee that a note larger than the cap will never be created. This in turn allows us to safely have
        // the same cap on withdrawals and refunds.
        assert(amount <= TX_AMOUNT_CAP, "amount exceeds per-tx cap");

        // Read before the first message to `to` below establishes the pair's handshake.
        // Safety: the lookup only decides whether the sender records a new counterparty for itself; a sender that
        // skips it loses nothing but its own history.
        let first_contact = (from != to) & unsafe { registry_handshake_secret(from, to).is_none() };

        let change = self.internal._subtract_balance(
            from,
            amount,
            INITIAL_TRANSFER_CALL_MAX_NOTES,
            INITIAL_TRANSFER_CALL_MAX_DEPOSITS,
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
        self.emit(Transfer { from, to, amount, meta }).deliver_to(to, MessageDelivery::onchain_unconstrained());

        // The key escrow that lets a sender reopen what it sent. The recipient's `Transfer` log is sealed under an
        // ephemeral ECDH secret the framework draws and discards, so the sender could otherwise never read its own
        // transfer back (its notes carry the amounts, never the `meta`). The wallet derives that draw from its own
        // master key and this nonce, so the nonce alone regenerates the ephemeral secret for whoever holds those
        // keys, and is meaningless to everyone else. That makes it one plain field rather than an encrypted message:
        // a published nonce needs no envelope, where a sealed one would cost a whole padded log. A self-transfer
        // needs no escrow, since the event above already reached this account.
        if from != to {
            // Safety: the nonce only lets the sender reopen a log it wrote itself, so a sender that supplies a bad
            // one loses nothing but its own record.
            let nonce = unsafe {
                capsules::load(
                    self.context.this_address(),
                    OXIDE_TOKEN_TRANSFER_KEY_NONCE_SLOT,
                    AztecAddress::zero(),
                )
            }
                .unwrap_or(0);
            if nonce != 0 {
                // One field element: the nonce rides in the tag, the single field every private log has, with no
                // payload beneath it. The protocol publishes that field siloed with the contract address, so what
                // lands on chain is a hash of this nonce rather than the nonce; the wallet derives the seed from
                // that siloed value, which it can compute in advance, so nothing needs to invert the hash. A tag is
                // only an address for discovery, and nothing discovers this log by tag, so the slot is free to carry
                // the escrow. It is random per transfer, where a constant would have marked every transfer of this
                // token on chain.
                self.context.emit_private_log_unsafe(nonce, BoundedVec::new());
            }
        }

        // The sender's own notes (the spent ones and the change) never name `to`, so the sender keeps one record per
        // counterparty, on first contact only; see `FirstContact`.
        if first_contact {
            self.emit(FirstContact { to }).deliver_to(from, MessageDelivery::onchain_unconstrained());
        }
    }

    // Withdraws `amount` from `from`'s private balance to L1.
    //
    // `processor_tip` and `prover_tip` are user-funded amounts the L1 portal deducts from `amount` at settlement to
    // pay the withdrawal processor and prover; the recipient receives `amount - processor_tip - prover_tip`.
    #[authorize_once("from", "authwit_nonce")]
    #[external("private")]
    fn withdraw(
        from: AztecAddress,
        l1_recipient: EthAddress,
        amount: u128,
        processor_tip: u128,
        prover_tip: u128,
        authwit_nonce: Field,
    ) {
        assert(l1_recipient != EthAddress::zero(), "withdraw recipient zero");
        assert(processor_tip + prover_tip <= amount, "tips exceed amount");
        assert(amount <= TX_AMOUNT_CAP, "amount exceeds cap");

        let portal = self.storage.portal_address.read();

        let change = self.internal._subtract_balance(
            from,
            amount,
            INITIAL_TRANSFER_CALL_MAX_NOTES,
            INITIAL_TRANSFER_CALL_MAX_DEPOSITS,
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

        let content_hash = get_withdraw_content_hash(l1_recipient, amount, processor_tip, prover_tip, randomness);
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

        let content_hash = get_register_signer_content_hash(pub_key_x_hi, pub_key_x_lo, pub_key_y_hi, pub_key_y_lo);

        self.context.consume_l1_to_l2_message(content_hash, [PORTAL_CONSTANT_SECRET], portal, message_leaf_index);

        self
            .storage
            .approved_signers
            .at(poseidon2_hash([pub_key_x_hi, pub_key_x_lo, pub_key_y_hi, pub_key_y_lo]))
            .write(true);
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
    fn recurse_subtract_balance_internal(account: AztecAddress, amount: u128) -> u128 {
        self.internal._subtract_balance(
            account,
            amount,
            RECURSIVE_TRANSFER_CALL_MAX_NOTES,
            RECURSIVE_TRANSFER_CALL_MAX_DEPOSITS,
        )
    }

    /// Spends notes and deposits until `amount` is reached and returns change amount that is to be credited to the
    /// `account` as a note by the calling function.
    #[internal("private")]
    fn _subtract_balance(account: AztecAddress, amount: u128, max_notes: u32, max_deposits: u32) -> u128 {
        let mut subtracted: u128 = 0;
        // Select only enough notes to cover `amount` so change stays below the per-tx cap.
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

        let portal = self.storage.portal_address.read();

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
            // Preprocessor is unconstrained; this is the hard guarantee that over-cap change is never created.
            assert(change <= TX_AMOUNT_CAP, "change exceeds per-tx cap");
            change
        } else {
            assert(subtracted > 0, "Balance too low");
            self.call_self.recurse_subtract_balance_internal(account, amount - subtracted)
        }
    }

    /// Verifies if a deposit is legitimate and stores it in a capsule for later processing.
    #[external("utility")]
    unconstrained fn store_deposit(
        inbox_index: Field,
        amount: u128,
        recipient: AztecAddress,
        shared_secret_salt: Field,
    ) {
        let portal = self.storage.portal_address.read();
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

    /// The token-siloed handshake secret from `sender` to `recipient`, or none where they never handshaked: what a
    /// wallet rebuilding `sender`'s history derives the tags of this token's messages from `sender` to `recipient`
    /// with, to find them again on chain (see `FirstContact`).
    #[external("utility")]
    unconstrained fn handshake_secret(sender: AztecAddress, recipient: AztecAddress) -> Option<Field> {
        registry_handshake_secret(sender, recipient)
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
}
