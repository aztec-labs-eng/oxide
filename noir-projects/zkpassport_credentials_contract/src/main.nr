use aztec::macros::aztec;

mod credential_note;
mod events;
mod identity_claim;
mod policy;
mod public_state;
mod read;
mod test;

/// Issues private credentials for the policies of any app, and tells an app whether an account holds one. It is the
/// counterpart of `ZKPassportCredentials` on L1.
///
/// Anyone can create a policy. The contract holds the policies, the credential notes of each account, and the rule of
/// one account per passport. It knows nothing of zkPassport: the evaluator of a policy checks the proofs. See
/// `zkpassport_policy_evaluator_interface`.
///
/// A private function reads past state. Thus a change of a `DelayedPublicMutable` has an effect after `CHANGE_DELAY`,
/// and a change made before then replaces it and starts the delay again. The view of a variable returns the value that
/// has an effect now. Its `pending_*` view returns the last value set, and the time from which it has an effect.
#[aztec]
pub contract ZkPassportCredentials {
    use crate::{
        credential_note::CredentialNote,
        events::{
            AccountBanned, AccountUnbanned, AdminUpdated, DomainUpdated, IssuerAdded, IssuerRemoved,
            PausedStatusChanged, PolicyCreated, PolicyCredentialDurationChanged, PolicyEvaluatorMigrated,
            PolicyEvaluatorUpdated, PolicyMetadataURLUpdated, PolicyRequirementsChanged, PolicyRetired,
        },
        identity_claim::claim_identity,
        policy::{
            compute_policy_id, METADATA_URL_WORDS, Policy, policy_scope as compute_policy_scope, policy_scope_hash,
            PolicyConfig, PolicyStatus, PolicyTerms, Standing,
        },
        public_state::{current_value, read_immutable, schedule_value, scheduled_value},
        read::{credential_options, read_credential, read_held_at_inclusion},
    };
    use aztec::{
        context::calls::{PrivateStaticCall, PublicStaticCall},
        keys::getters::get_public_keys,
        macros::{functions::{external, initializer, internal, view}, storage::storage},
        messages::delivery::MessageDelivery,
        note::{
            note_getter_options::{NoteGetterOptions, SortOrder},
            note_interface::NoteProperties,
            note_viewer_options::NoteViewerOptions,
        },
        protocol::{abis::function_selector::FunctionSelector, address::AztecAddress, traits::ToField},
        state_vars::{DelayedPublicMutable, Map, Owned, PrivateSet, PublicImmutable, PublicMutable},
        utils::comparison::Comparator,
    };
    use zkpassport_policy_evaluator_interface::{
        CompiledRequirements, PolicyEvaluationResult, PROOF_KIND_DEVICE_ATTESTED, PROOF_KIND_GOVERNMENT_SIGNED,
        REQUIREMENTS_WORDS,
    };

    /// The upper limit of a policy's `credential_duration`: 10 years, in seconds.
    pub global MAX_CREDENTIAL_DURATION: u64 = 10 * 365 * 86400;

    /// The time until a change has an effect in private functions: one day, the longest life of a transaction.
    pub global CHANGE_DELAY: u64 = 86400;

    /// The largest number of accounts in one `owner_issue_batch` call.
    pub global MAX_ISSUE_BATCH: u32 = 4;

    /// The largest number of accounts in one `ban_batch` or `unban_batch` call. Each account takes 6 of the 63 public
    /// writes of a transaction.
    pub global MAX_BAN_BATCH: u32 = 8;

    #[storage]
    struct Storage<Context> {
        admin: PublicMutable<AztecAddress, Context>,
        /// The evaluator that each new policy gets.
        policy_evaluator: PublicMutable<AztecAddress, Context>,
        paused: DelayedPublicMutable<bool, CHANGE_DELAY, Context>,
        domain_version: DelayedPublicMutable<u32, CHANGE_DELAY, Context>,
        /// The domain of each version.
        domains: Map<u32, PublicImmutable<Field, Context>, Context>,
        policies: Map<u128, PublicImmutable<PolicyConfig, Context>, Context>,
        status: Map<u128, DelayedPublicMutable<PolicyStatus, CHANGE_DELAY, Context>, Context>,
        /// The terms of each version of a policy.
        terms: Map<u128, Map<u32, PublicImmutable<PolicyTerms, Context>, Context>, Context>,
        /// The requirements that `terms` holds in their compiled form, for wallets.
        requirements: Map<u128, Map<u32, PublicImmutable<[u128; REQUIREMENTS_WORDS], Context>, Context>, Context>,
        metadata_url: Map<u128, PublicMutable<[Field; METADATA_URL_WORDS], Context>, Context>,
        /// Issuer, then policy: the accounts that can issue credentials without a proof, in addition to the owner.
        is_issuer: Map<AztecAddress, Map<u128, DelayedPublicMutable<bool, CHANGE_DELAY, Context>, Context>, Context>,
        /// Account, then policy.
        standing: Map<AztecAddress, Map<u128, DelayedPublicMutable<Standing, CHANGE_DELAY, Context>, Context>, Context>,
        credentials: Owned<PrivateSet<CredentialNote, Context>, Context>,
    }

    /// `domain` is the hash of the hostname that the wallet's zkPassport requests come from, as a proof carries it.
    #[external("public")]
    #[initializer]
    fn constructor(domain: Field, admin: AztecAddress, policy_evaluator: AztecAddress) {
        assert(domain != 0, "zero domain");
        assert(!admin.is_zero(), "zero address");
        assert(!policy_evaluator.is_zero(), "zero address");
        self.storage.domains.at(0).initialize(domain);
        self.storage.admin.write(admin);
        self.storage.policy_evaluator.write(policy_evaluator);
    }

    /// Creates a policy that the caller owns, under `compute_policy_id(caller, salt)`, and returns the id. It fails for
    /// an id in use, thus a second send of the same call fails.
    ///
    /// The policy keeps the current evaluator, which must accept `requirements`. See `PolicyConfig` and `PolicyTerms`
    /// for the other arguments.
    #[external("public")]
    fn create_policy(
        salt: u128,
        requirements: [u128; REQUIREMENTS_WORDS],
        credential_duration: u64,
        metadata_url: [Field; METADATA_URL_WORDS],
        enforce_uniqueness: bool,
        owner_issuable: bool,
        owner_bannable: bool,
        owner_editable: bool,
    ) -> u128 {
        assert(!scheduled_value(self.storage.paused).0, "paused");

        let owner = self.msg_sender();
        let policy_id = compute_policy_id(owner, salt);
        assert(policy_id != 0, "zero policy id");
        self.storage.policies.at(policy_id).initialize(
            PolicyConfig {
                owner,
                scope: policy_scope_hash(policy_id),
                enforce_uniqueness,
                owner_issuable,
                owner_bannable,
                owner_editable,
            },
        );
        self.storage.metadata_url.at(policy_id).write(metadata_url);
        self.internal._write_terms(
            policy_id,
            0,
            self.storage.policy_evaluator.read(),
            requirements,
            credential_duration,
        );
        self.emit(PolicyCreated { policy_id, owner });
        policy_id
    }

    #[internal("public")]
    fn _write_terms(
        policy_id: u128,
        version: u32,
        evaluator: AztecAddress,
        requirements: [u128; REQUIREMENTS_WORDS],
        credential_duration: u64,
    ) {
        assert(credential_duration != 0, "duration is zero");
        assert(credential_duration <= MAX_CREDENTIAL_DURATION, "duration above the maximum");

        let compiled = self.view(PublicStaticCall::<_, _, CompiledRequirements>::new(
            evaluator,
            comptime { FunctionSelector::from_signature("validate_requirements([u128;32])") },
            "validate_requirements",
            requirements.map(|word: u128| word as Field),
        ));
        self.storage.terms.at(policy_id).at(version).initialize(PolicyTerms { evaluator, compiled, credential_duration });
        self.storage.requirements.at(policy_id).at(version).initialize(requirements);
    }

    /// Changes what a proof must show for a new credential. A credential that an account holds stays valid.
    #[external("public")]
    fn set_requirements(policy_id: u128, requirements: [u128; REQUIREMENTS_WORDS]) {
        let terms = self.internal._editable_terms(policy_id);
        self.internal._change_terms(policy_id, terms.evaluator, requirements, terms.credential_duration);
        self.emit(PolicyRequirementsChanged { policy_id });
    }

    /// Moves a policy to the current evaluator, with requirements in the schema of that evaluator.
    #[external("public")]
    fn migrate_evaluator(policy_id: u128, requirements: [u128; REQUIREMENTS_WORDS]) {
        let terms = self.internal._editable_terms(policy_id);
        let new_evaluator = self.storage.policy_evaluator.read();
        self.internal._change_terms(policy_id, new_evaluator, requirements, terms.credential_duration);
        self.emit(PolicyEvaluatorMigrated { policy_id, old_evaluator: terms.evaluator, new_evaluator });
        self.emit(PolicyRequirementsChanged { policy_id });
    }

    /// Changes how long a new credential lasts.
    #[external("public")]
    fn set_credential_duration(policy_id: u128, credential_duration: u64) {
        let terms = self.internal._editable_terms(policy_id);
        let (status, _) = scheduled_value(self.storage.status.at(policy_id));
        let requirements = read_immutable(
            self.storage.requirements.at(policy_id).at(status.terms_version),
        );
        self.internal._change_terms(policy_id, terms.evaluator, requirements, credential_duration);
        self.emit(PolicyCredentialDurationChanged { policy_id, credential_duration });
    }

    /// Returns the last terms set for a policy that the caller can edit. An edit starts from them, so it keeps an
    /// earlier edit that has no effect yet.
    #[internal("public")]
    fn _editable_terms(policy_id: u128) -> PolicyTerms {
        assert(self.internal._owned_policy(policy_id).owner_editable, "policy not editable");
        let (status, _) = scheduled_value(self.storage.status.at(policy_id));
        // An edit would start the delay of the retirement again.
        assert(status.retired_at == 0, "policy retired");
        read_immutable(self.storage.terms.at(policy_id).at(status.terms_version))
    }

    #[internal("public")]
    fn _change_terms(
        policy_id: u128,
        evaluator: AztecAddress,
        requirements: [u128; REQUIREMENTS_WORDS],
        credential_duration: u64,
    ) {
        let (mut status, _) = scheduled_value(self.storage.status.at(policy_id));
        status.terms_version += 1;
        self.internal._write_terms(policy_id, status.terms_version, evaluator, requirements, credential_duration);
        schedule_value(self.storage.status.at(policy_id), status);
    }

    /// Returns the policy. Fails unless the caller owns it.
    #[internal("public")]
    fn _owned_policy(policy_id: u128) -> PolicyConfig {
        let policy = read_immutable(self.storage.policies.at(policy_id));
        assert(self.msg_sender() == policy.owner, "caller is not the policy owner");
        policy
    }

    /// Changes the metadata URL at once, also for a policy that is not editable or is retired.
    #[external("public")]
    fn set_metadata_url(policy_id: u128, url: [Field; METADATA_URL_WORDS]) {
        let _ = self.internal._owned_policy(policy_id);
        self.storage.metadata_url.at(policy_id).write(url);
        self.emit(PolicyMetadataURLUpdated { policy_id });
    }

    /// Lets `issuer` issue credentials for a policy without a proof, as the owner can.
    #[external("public")]
    fn add_issuer(issuer: AztecAddress, policy_id: u128) {
        assert(self.internal._owned_policy(policy_id).owner_issuable, "policy not issuable by the owner");
        assert(!issuer.is_zero(), "zero address");
        let is_issuer = self.storage.is_issuer.at(issuer).at(policy_id);
        assert(!scheduled_value(is_issuer).0, "already an issuer");
        schedule_value(is_issuer, true);
        self.emit(IssuerAdded { policy_id, issuer });
    }

    #[external("public")]
    fn remove_issuer(issuer: AztecAddress, policy_id: u128) {
        let _ = self.internal._owned_policy(policy_id);
        let is_issuer = self.storage.is_issuer.at(issuer).at(policy_id);
        assert(scheduled_value(is_issuer).0, "not an issuer");
        schedule_value(is_issuer, false);
        self.emit(IssuerRemoved { policy_id, issuer });
    }

    /// Ends each credential that `account` holds for a policy, and stops new ones. The owner of the policy and its issuers
    /// can call it.
    #[external("public")]
    fn ban(account: AztecAddress, policy_id: u128) {
        self.internal._assert_can_ban(policy_id);
        assert(!scheduled_value(self.storage.standing.at(account).at(policy_id)).0.banned, "account banned");
        self.internal._set_banned(account, policy_id, true);
    }

    /// `ban` for each of `accounts` that is not banned.
    #[external("public")]
    fn ban_batch(accounts: BoundedVec<AztecAddress, MAX_BAN_BATCH>, policy_id: u128) {
        self.internal._assert_can_ban(policy_id);
        for i in 0..accounts.len() {
            self.internal._set_banned(accounts.get(i), policy_id, true);
        }
    }

    /// Lets a banned account get a new credential. The credentials that the ban ended stay invalid.
    #[external("public")]
    fn unban(account: AztecAddress, policy_id: u128) {
        self.internal._assert_can_ban(policy_id);
        assert(scheduled_value(self.storage.standing.at(account).at(policy_id)).0.banned, "account not banned");
        self.internal._set_banned(account, policy_id, false);
    }

    /// `unban` for each of `accounts` that is banned.
    #[external("public")]
    fn unban_batch(accounts: BoundedVec<AztecAddress, MAX_BAN_BATCH>, policy_id: u128) {
        self.internal._assert_can_ban(policy_id);
        for i in 0..accounts.len() {
            self.internal._set_banned(accounts.get(i), policy_id, false);
        }
    }

    #[internal("public")]
    fn _assert_can_ban(policy_id: u128) {
        let policy = read_immutable(self.storage.policies.at(policy_id));
        let caller = self.msg_sender();
        assert(
            (caller == policy.owner) | scheduled_value(self.storage.is_issuer.at(caller).at(policy_id)).0,
            "caller is not the policy owner or an issuer",
        );
        assert(policy.owner_bannable, "policy not bannable");
    }

    /// Does nothing for an account that has the requested state already.
    #[internal("public")]
    fn _set_banned(account: AztecAddress, policy_id: u128, banned: bool) {
        let variable = self.storage.standing.at(account).at(policy_id);
        let (mut standing, since) = scheduled_value(variable);
        if standing.banned != banned {
            // A change would replace a pending ban before it ends the credentials, or start its delay again.
            assert(since <= self.context.timestamp(), "a change of the ban is pending");
            standing.banned = banned;
            if banned {
                standing.ban_count += 1;
                self.emit(AccountBanned { account, policy_id });
            } else {
                self.emit(AccountUnbanned { account, policy_id });
            }
            schedule_value(variable, standing);
        }
    }

    /// Stops the issuance of credentials for a policy, for good. A credential that an account holds stays valid.
    #[external("public")]
    fn retire(policy_id: u128) {
        let _ = self.internal._owned_policy(policy_id);
        let (mut status, _) = scheduled_value(self.storage.status.at(policy_id));
        // A second call would start the delay again.
        assert(status.retired_at == 0, "policy retired");
        status.retired_at = self.context.timestamp();
        schedule_value(self.storage.status.at(policy_id), status);
        self.emit(PolicyRetired { policy_id });
    }

    /// Stops the issuance of credentials and the creation of policies. A credential that an account holds stays valid.
    #[external("public")]
    fn pause() {
        self.internal._set_paused(true);
    }

    #[external("public")]
    fn unpause() {
        self.internal._set_paused(false);
    }

    #[internal("public")]
    fn _set_paused(paused: bool) {
        self.internal._assert_admin();
        // A second call would start the delay again.
        assert(scheduled_value(self.storage.paused).0 != paused, "paused status does not change");
        schedule_value(self.storage.paused, paused);
        self.emit(PausedStatusChanged { paused });
    }

    #[external("public")]
    fn transfer_admin(new_admin: AztecAddress) {
        self.internal._assert_admin();
        assert(!new_admin.is_zero(), "zero address");
        self.emit(AdminUpdated { old_admin: self.storage.admin.read(), new_admin });
        self.storage.admin.write(new_admin);
    }

    /// Sets the evaluator of the policies that are created from now on.
    #[external("public")]
    fn set_policy_evaluator(new_evaluator: AztecAddress) {
        self.internal._assert_admin();
        assert(!new_evaluator.is_zero(), "zero address");
        self.emit(PolicyEvaluatorUpdated { old_evaluator: self.storage.policy_evaluator.read(), new_evaluator });
        self.storage.policy_evaluator.write(new_evaluator);
    }

    /// Changes the domain that the proofs of each policy must have. A passport has another identifier in each domain,
    /// so a passport that an account claimed can then go to another account.
    #[external("public")]
    fn set_domain(new_domain: Field) {
        self.internal._assert_admin();
        assert(new_domain != 0, "zero domain");
        let (version, _) = scheduled_value(self.storage.domain_version);
        self.emit(DomainUpdated { old_domain: read_immutable(self.storage.domains.at(version)), new_domain });
        self.storage.domains.at(version + 1).initialize(new_domain);
        schedule_value(self.storage.domain_version, version + 1);
    }

    #[internal("public")]
    fn _assert_admin() {
        assert(self.msg_sender() == self.storage.admin.read(), "caller is not the admin");
    }

    /// Issues a credential for `policy_id` to `user`, against a proof that the evaluator of the policy accepts.
    /// `proof_kind` is `PROOF_KIND_GOVERNMENT_SIGNED` or `PROOF_KIND_DEVICE_ATTESTED`. The wallet stores the proof in
    /// capsules of the evaluator, under `user`.
    ///
    /// Any account or contract can send the call, but only a PXE that has the keys of `user` can prove it. Thus nobody
    /// else can use a proof again to restore a credential that `user` renounced.
    #[external("private")]
    fn issue(user: AztecAddress, policy_id: u128, proof_kind: u8) {
        assert(!user.is_zero(), "zero address");
        let (policy, terms) = self.internal._open_policy(policy_id);
        let ban_count = self.internal._ban_count(user, policy_id);
        let domain = self.storage.domains.at(self.storage.domain_version.get_current_value()).read();
        // The kernel proves that the PXE has this key, also for a policy without the one-account rule.
        let nhk_app = self.context.request_nhk_app(get_public_keys(user).npk_m_hash);

        assert(
            (proof_kind == PROOF_KIND_GOVERNMENT_SIGNED) | (proof_kind == PROOF_KIND_DEVICE_ATTESTED),
            "unknown proof kind",
        );
        let selector = terms.compiled.selectors[proof_kind as u32 - 1];
        assert(selector != 0, "proof kind not accepted by the policy");
        let result = self.view(PrivateStaticCall::<_, _, PolicyEvaluationResult>::new(
            terms.evaluator,
            FunctionSelector::from_u32(selector),
            "evaluate",
            [user.to_field(), domain, policy.scope].concat(terms.compiled.checks).concat([
                policy.enforce_uniqueness as Field,
            ]),
        ));

        // A credential counts from the earlier of the proof's date and the anchor block's time. Thus a credential
        // never lasts past the proof's date plus the duration.
        let anchor_time = self.context.get_anchor_block_header().timestamp();
        let issued_at = std::cmp::min(result.proof_date, anchor_time);
        let held_until = issued_at + terms.credential_duration;
        assert(held_until > anchor_time, "credential expired");

        if policy.enforce_uniqueness {
            assert(result.nullifier != 0, "missing nullifier");
            claim_identity(self.context, policy_id, result.nullifier, user, nhk_app);
        }

        self.storage.credentials.at(user).insert(CredentialNote { policy_id, held_until, ban_count }).deliver(
            MessageDelivery::onchain_unconstrained(),
        );
    }

    /// Returns a policy with its terms. Fails when the contract issues no credentials for it now.
    #[internal("private")]
    fn _open_policy(policy_id: u128) -> (PolicyConfig, PolicyTerms) {
        assert(!self.storage.paused.get_current_value(), "paused");
        // Fails for a policy id that has no policy.
        let policy = self.storage.policies.at(policy_id).read();
        let status = self.storage.status.at(policy_id).get_current_value();
        assert(status.retired_at == 0, "policy retired");
        (policy, self.storage.terms.at(policy_id).at(status.terms_version).read())
    }

    /// Returns the `ban_count` that a valid credential of `account` has. Fails when the account is banned.
    ///
    /// It does not read if the policy is bannable, because the standing for another policy is always zero.
    #[internal("private")]
    fn _ban_count(account: AztecAddress, policy_id: u128) -> u32 {
        let standing = self.storage.standing.at(account).at(policy_id).get_current_value();
        assert(!standing.banned, "account banned");
        standing.ban_count
    }

    /// Issues a credential to `account` without a proof. The caller must be the owner of the policy or an issuer. The
    /// rule of one account per passport does not apply, because there is no passport.
    #[external("private")]
    fn owner_issue(account: AztecAddress, policy_id: u128) {
        let held_until = self.internal._open_owner_issue(policy_id);
        self.internal._insert_unproven(account, policy_id, held_until);
    }

    /// `owner_issue` for each of `accounts`.
    #[external("private")]
    fn owner_issue_batch(accounts: BoundedVec<AztecAddress, MAX_ISSUE_BATCH>, policy_id: u128) {
        let held_until = self.internal._open_owner_issue(policy_id);
        for i in 0..MAX_ISSUE_BATCH {
            if i < accounts.len() {
                self.internal._insert_unproven(accounts.get_unchecked(i), policy_id, held_until);
            }
        }
    }

    /// Returns the end of a credential that the caller issues now. Fails when the caller cannot issue one.
    #[internal("private")]
    fn _open_owner_issue(policy_id: u128) -> u64 {
        let (policy, terms) = self.internal._open_policy(policy_id);
        assert(policy.owner_issuable, "policy not issuable by the owner");
        let caller = self.msg_sender();
        if caller != policy.owner {
            assert(
                self.storage.is_issuer.at(caller).at(policy_id).get_current_value(),
                "caller is not the policy owner or an issuer",
            );
        }
        self.context.get_anchor_block_header().timestamp() + terms.credential_duration
    }

    #[internal("private")]
    fn _insert_unproven(account: AztecAddress, policy_id: u128, held_until: u64) {
        assert(!account.is_zero(), "zero address");
        let ban_count = self.internal._ban_count(account, policy_id);
        // The sender is not the holder, so the contract proves that the holder can find the note.
        self.storage.credentials.at(account).insert(CredentialNote { policy_id, held_until, ban_count }).deliver(
            MessageDelivery::onchain_constrained(),
        );
    }

    /// Nullifies the caller's credentials for `policy_id`, at most 16 in one call. Fails when the caller has none.
    ///
    /// It is a tool for the caller, and no proof for others: the PXE selects the notes, so others cannot tell if some
    /// are left. A transaction with an older anchor block can use a credential for at most one more day.
    #[external("private")]
    fn renounce(policy_id: u128) {
        let options = NoteGetterOptions::new().select(CredentialNote::properties().policy_id, Comparator.EQ, policy_id);
        let renounced = self.storage.credentials.at(self.msg_sender()).pop_notes(options);
        assert(renounced.len() != 0, "nothing to renounce");
    }

    /// Fails unless `account` holds a credential for `policy_id` when the transaction is included in a block. Thus the
    /// transaction expires with the credential, which others can see when the credential has less than a day left.
    ///
    /// Apps call the reads statically, by address and selector. Only a PXE that has the keys of `account` can prove
    /// them.
    #[external("private")]
    #[view]
    fn assert_held(account: AztecAddress, policy_id: u128) {
        let ban_count = self.internal._ban_count(account, policy_id);
        read_held_at_inclusion(
            self.context,
            self.storage.credentials.at(account),
            policy_id,
            ban_count,
        );
    }

    /// Fails unless `account` holds a credential for `policy_id` through `deadline`.
    #[external("private")]
    #[view]
    fn assert_held_until(account: AztecAddress, policy_id: u128, deadline: u64) {
        let options = credential_options(
            policy_id,
            self.internal._ban_count(account, policy_id),
            deadline,
        );
        let _ = read_credential(self.context, self.storage.credentials.at(account), options);
    }

    /// Returns the time until which `account` holds a credential for `policy_id`, or 0 when it has none.
    #[external("utility")]
    unconstrained fn held_until(account: AztecAddress, policy_id: u128) -> u64 {
        let standing = self.storage.standing.at(account).at(policy_id).get_current_value();
        let options = NoteViewerOptions::new()
            .select(CredentialNote::properties().policy_id, Comparator.EQ, policy_id)
            .select(CredentialNote::properties().ban_count, Comparator.EQ, standing.ban_count)
            .sort(CredentialNote::properties().held_until, SortOrder.DESC)
            .set_limit(1);
        let notes = self.storage.credentials.at(account).view_notes(options);
        if standing.banned | (notes.len() == 0) {
            0
        } else {
            notes.get(0).held_until
        }
    }

    /// Fails for an id that has no policy.
    #[external("public")]
    #[view]
    fn get_policy(policy_id: u128) -> pub Policy {
        let config = read_immutable(self.storage.policies.at(policy_id));
        let status = current_value(self.storage.status.at(policy_id));
        Policy { config, status, terms: read_immutable(self.storage.terms.at(policy_id).at(status.terms_version)) }
    }

    #[external("public")]
    #[view]
    fn pending_status(policy_id: u128) -> pub (PolicyStatus, u64) {
        scheduled_value(self.storage.status.at(policy_id))
    }

    /// Returns the requirements of `version` of the terms, which a proof request needs.
    #[external("public")]
    #[view]
    fn get_requirements(policy_id: u128, version: u32) -> pub [u128; REQUIREMENTS_WORDS] {
        read_immutable(self.storage.requirements.at(policy_id).at(version))
    }

    #[external("public")]
    #[view]
    fn uri(policy_id: u128) -> pub [Field; METADATA_URL_WORDS] {
        self.storage.metadata_url.at(policy_id).read()
    }

    #[external("public")]
    #[view]
    fn policy_scope(policy_id: u128) -> pub str<66> {
        compute_policy_scope(policy_id)
    }

    #[external("public")]
    #[view]
    fn is_issuer(issuer: AztecAddress, policy_id: u128) -> pub bool {
        current_value(self.storage.is_issuer.at(issuer).at(policy_id))
    }

    #[external("public")]
    #[view]
    fn pending_is_issuer(issuer: AztecAddress, policy_id: u128) -> pub (bool, u64) {
        scheduled_value(self.storage.is_issuer.at(issuer).at(policy_id))
    }

    #[external("public")]
    #[view]
    fn banned(account: AztecAddress, policy_id: u128) -> pub bool {
        current_value(self.storage.standing.at(account).at(policy_id)).banned
    }

    #[external("public")]
    #[view]
    fn pending_banned(account: AztecAddress, policy_id: u128) -> pub (bool, u64) {
        let (standing, since) = scheduled_value(self.storage.standing.at(account).at(policy_id));
        (standing.banned, since)
    }

    #[external("public")]
    #[view]
    fn admin() -> pub AztecAddress {
        self.storage.admin.read()
    }

    #[external("public")]
    #[view]
    fn policy_evaluator() -> pub AztecAddress {
        self.storage.policy_evaluator.read()
    }

    #[external("public")]
    #[view]
    fn paused() -> pub bool {
        current_value(self.storage.paused)
    }

    #[external("public")]
    #[view]
    fn pending_paused() -> pub (bool, u64) {
        scheduled_value(self.storage.paused)
    }

    #[external("public")]
    #[view]
    fn domain() -> pub Field {
        read_immutable(
            self.storage.domains.at(current_value(self.storage.domain_version)),
        )
    }

    #[external("public")]
    #[view]
    fn pending_domain() -> pub (Field, u64) {
        let (version, since) = scheduled_value(self.storage.domain_version);
        (read_immutable(self.storage.domains.at(version)), since)
    }
}
