use aztec::macros::aztec;

mod credential_note;
mod identity_claim;
mod policy;
mod service;
mod test;

/// Issues private credentials against zkPassport proofs, and tells an app whether an account holds a credential for a
/// policy through a given time.
///
/// The contract holds the policies, the credential notes of each account, and the rule of one account per passport.
#[aztec]
pub contract ZkPassportCredentials {
    use crate::{credential_note::CredentialNote, identity_claim::claim_identity, policy::Policy, service::Service};
    use aztec::{
        macros::{functions::{external, initializer, internal, view}, storage::storage},
        messages::delivery::MessageDelivery,
        note::{
            note_getter_options::{NoteGetterOptions, SortOrder},
            note_interface::NoteProperties,
            note_viewer_options::NoteViewerOptions,
        },
        protocol::address::AztecAddress,
        state_vars::{Map, Owned, PrivateSet, PublicImmutable, PublicMutable},
        utils::comparison::Comparator,
    };
    use zkpassport_aztec_verifier::{
        commitments::nationality_exclusion_commitment_sorted,
        constants::{NULLIFIER_TYPE_SALTED, VERIFICATION_METHOD_ICAO_CHIP},
        query::Query,
        verify::{registry_or, scope_hash, ServiceConfig, VerifiedProof, verify_zkpassport_proof_with_registry},
    };

    /// The scope of every proof. With the domain and the salted identifier, it gives a passport one identifier in this
    /// contract.
    global SCOPE: Field = scope_hash("verified-portal");

    /// The upper limit of a policy's `duration`: 10 years, in seconds.
    pub global MAX_CREDENTIAL_DURATION: u64 = 10 * 365 * 86400;

    /// The largest number of excluded countries in a policy.
    pub global MAX_EXCLUDED_COUNTRIES: u32 = 16;

    #[storage]
    struct Storage<Context> {
        /// The only address that can call `create_policy`.
        admin: PublicImmutable<AztecAddress, Context>,
        service: PublicImmutable<Service, Context>,
        /// The id of the next policy.
        policy_count: PublicMutable<u32, Context>,
        policies: Map<u32, PublicImmutable<Policy, Context>, Context>,
        /// Read by `assert_valid_until`, never nullified.
        credentials: Owned<PrivateSet<CredentialNote, Context>, Context>,
        /// The excluded countries of each policy, for wallets. Private functions read the commitment in the policy.
        excluded_nationalities: Map<u32, PublicImmutable<[u32; MAX_EXCLUDED_COUNTRIES], Context>, Context>,
    }

    /// `domain` is the `scope_hash` of the hostname that the wallet's zkPassport requests come from. With `dev_mode`,
    /// `issue` also accepts proofs of zkPassport's mock documents. `issue` checks proofs against `local_registry` in TXE
    /// and on a local network, and against zkPassport's registry on the Aztec testnet and mainnet. Nothing changes them.
    #[external("public")]
    #[initializer]
    fn constructor(admin: AztecAddress, domain: Field, dev_mode: bool, local_registry: AztecAddress) {
        self.storage.admin.initialize(admin);
        self.storage.service.initialize(Service { domain, dev_mode, local_registry });
    }

    /// Adds policy `policy_id`, which must be the next id. Thus a second send of the same call fails. Nothing changes
    /// or removes a policy.
    ///
    /// `excluded` holds ISO alpha-3 country codes as 24-bit numbers, `(b0 << 16) | (b1 << 8) | b2`: strictly
    /// ascending, with zeros after the last code. It holds at least one code.
    #[external("public")]
    fn create_policy(
        policy_id: u32,
        duration: u64,
        enforce_uniqueness: bool,
        binding_period: u64,
        identity_namespace: Field,
        excluded: [u32; MAX_EXCLUDED_COUNTRIES],
    ) {
        assert(self.msg_sender() == self.storage.admin.read(), "caller is not the admin");
        assert(duration != 0, "duration is zero");
        assert(duration <= MAX_CREDENTIAL_DURATION, "duration above the maximum");
        // A policy without the rule of one account per passport has no binding period and no namespace.
        assert(enforce_uniqueness | (binding_period == 0), "binding period without the one-account rule");
        assert(enforce_uniqueness | (identity_namespace == 0), "namespace without the one-account rule");
        // A credential lasts at most one binding period, so at most two accounts hold a live credential for one
        // passport.
        assert((binding_period == 0) | (duration <= binding_period), "duration above the binding period");

        // Fails unless the list has the form above and each code is three letters A to Z.
        let nationality_exclusion = nationality_exclusion_commitment_sorted(excluded);

        let id = self.storage.policy_count.read();
        assert(policy_id == id, "policy id is not the next id");
        self.storage.policies.at(id).initialize(
            Policy { duration, enforce_uniqueness, binding_period, identity_namespace, nationality_exclusion },
        );
        self.storage.excluded_nationalities.at(id).initialize(excluded);
        self.storage.policy_count.write(id + 1);
    }

    /// Issues a credential for `policy_id` to `user`: checks the zkPassport proof, applies the rule of one account
    /// per passport, and stores the credential.
    ///
    /// The caller is not checked and no authwit is read. The proof is bound to `user`, and under the rule of one
    /// account per passport the claim needs the nullifier key of `user`.
    #[external("private")]
    fn issue(user: AztecAddress, policy_id: u32) {
        // Fails for a policy id that has no policy.
        let policy = self.storage.policies.at(policy_id).read();
        let verified = self.internal._verify(user, policy.nationality_exclusion);

        // A credential counts from the earlier of the proof's date and the anchor block's time. Thus a credential
        // never lasts past the proof's date plus the duration. The library accepts a proof dated at most one hour
        // ahead of the anchor block. Such a proof, sent again after a later anchor block, gets a later expiry, up to
        // that limit.
        let anchor_time = self.context.get_anchor_block_header().timestamp();
        let issued_at = std::cmp::min(verified.current_date, anchor_time);
        let expiry = issued_at + policy.duration;
        assert(expiry > anchor_time, "credential expired");

        if policy.enforce_uniqueness {
            // A passport stays with one account until the binding period of the claim ends. Periods are fixed
            // windows counted from the Unix epoch. A binding period of 0 never ends: each issuance has period
            // index 0.
            let period_index = if policy.binding_period == 0 {
                0
            } else {
                (issued_at / policy.binding_period) as Field
            };
            // The length of the period is a component because a period index means a different time under each
            // length.
            claim_identity(
                self.context,
                [policy.identity_namespace, policy.binding_period as Field, period_index],
                verified.unique_identifier,
                user,
            );
        }

        self.storage.credentials.at(user).insert(CredentialNote { policy_id, expiry }).deliver(
            MessageDelivery::onchain_unconstrained(),
        );
    }

    /// The one proof shape. Each policy has the same checks: sanctions, a strict face match, and a nationality that
    /// is not in the excluded countries of the policy. The query binds the proof to `user`, and the library adds the
    /// bind to the network. The capsules are read under `user`.
    ///
    /// Only chip-read documents are accepted, because an Aadhaar carries no nationality to exclude.
    #[internal("private")]
    fn _verify(user: AztecAddress, nationality_exclusion: Field) -> VerifiedProof {
        let service = self.storage.service.read();
        let mut config = ServiceConfig::from_domain_hash(service.domain)
            .unique_identifier_type(NULLIFIER_TYPE_SALTED)
            .allow_method(VERIFICATION_METHOD_ICAO_CHIP);
        config.scope = SCOPE;
        config.dev_mode = service.dev_mode;

        let query = Query::new().sanctions().strict_face_match().nationality_out_commitment(nationality_exclusion);
        let registry = registry_or(self.context, service.local_registry);
        verify_zkpassport_proof_with_registry(
            self.context,
            registry,
            user,
            config,
            query.bind_user_address(user),
        )
    }

    /// Fails unless `user` holds a credential for `policy_id` that is valid through `deadline`.
    ///
    /// Apps call this function statically, by address and selector. The note is read, not nullified.
    #[external("private")]
    #[view]
    fn assert_valid_until(user: AztecAddress, policy_id: u32, deadline: u64) {
        // `get_notes` constrains each note that it returns against the two selects.
        let options = NoteGetterOptions::new()
            .select(CredentialNote::properties().policy_id, Comparator.EQ, policy_id)
            .select(CredentialNote::properties().expiry, Comparator.GTE, deadline)
            .set_limit(1);
        assert(self.storage.credentials.at(user).get_notes(options).len() == 1, "no credential through the deadline");
    }

    /// Returns the latest expiry of the credentials that `owner` holds for `policy_id`, or 0 when it holds none.
    #[external("utility")]
    unconstrained fn valid_until(owner: AztecAddress, policy_id: u32) -> u64 {
        let options = NoteViewerOptions::new()
            .select(CredentialNote::properties().policy_id, Comparator.EQ, policy_id)
            .sort(CredentialNote::properties().expiry, SortOrder.DESC)
            .set_limit(1);
        let notes = self.storage.credentials.at(owner).view_notes(options);
        if notes.len() == 0 {
            0
        } else {
            notes.get(0).expiry
        }
    }

    /// Returns the countries that a proof for `policy_id` must exclude, in the form `create_policy` takes.
    #[external("utility")]
    unconstrained fn get_excluded_nationalities(policy_id: u32) -> [u32; MAX_EXCLUDED_COUNTRIES] {
        self.storage.excluded_nationalities.at(policy_id).read()
    }
}
