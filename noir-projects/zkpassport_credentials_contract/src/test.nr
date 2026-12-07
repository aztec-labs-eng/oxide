// TXE does not run the recursive proof check. These tests cover each other check of `issue`, the rule of one account
// per passport, the policies and the reads. zkpassport-packages tests the recursive proof check.
mod issuance;
mod policies;
mod reads;
mod uniqueness;

use crate::ZkPassportCredentials::{self, MAX_EXCLUDED_COUNTRIES};
use aztec::{
    context::calls::PrivateCall,
    oracle::capsules,
    protocol::{abis::function_selector::FunctionSelector, address::AztecAddress, traits::{Serialize, ToField}},
    test::helpers::{test_environment::{CallPrivateOptions, TestEnvironment}, txe_oracles::get_last_tx_effects},
};
use zkpassport::{
    app_attest::{APPLE_ROOT_KEY_HASH, IOS_APP_ID_HASH},
    commitments::{bind_commitment, face_match_commitment, nationality_exclusion_commitment, sanctions_commitment},
    constants::{
        APP_ATTEST_ENV_PRODUCTION, FACE_MATCH_CAPSULE_SLOT, FACE_MATCH_MODE_STRICT, NULLIFIER_TYPE_SALTED,
        PROOF_CAPSULE_SLOT, PROOF_FIELDS, SANCTIONS_CAPSULE_SLOT, VERIFICATION_METHOD_ICAO_CHIP, VK_FIELDS,
    },
    fixtures::{
        proof::{
            AGE_FIXTURE_BLOB, AGE_FIXTURE_CERT_ROOT, AGE_FIXTURE_CIRCUIT_ROOT, AGE_FIXTURE_CIRCUIT_VERSION,
            AGE_FIXTURE_VK_HASH,
        },
        txe::TXE_CHAIN_ID,
    },
};
use zkpassport_aztec_verifier::verify::scope_hash;
use zkpassport_registry_contract::{
    local_network_registry::{
        deploy_local_network_registry, LOCAL_NETWORK_REGISTRY_ADDRESS, LOCAL_NETWORK_REGISTRY_ADMIN,
        LOCAL_NETWORK_REGISTRY_OPERATOR, seed_local_network_registry,
    },
    types::REGISTRY_SANCTIONS,
    ZKPassportRegistry,
};

pub(crate) global DAY: u64 = 86400;

/// The binding period of the policies in these tests, unless a test sets another.
pub(crate) global PERIOD: u64 = 30 * DAY;

/// 2050-01-01, the first second of a binding period of `PERIOD`. Each test starts at this time.
pub(crate) global T0: u64 = 974 * PERIOD;

/// The identity namespace of the policies in these tests, unless a test sets another.
pub(crate) global NAMESPACE: Field = 0x6e73;

/// Iran and North Korea, as `create_policy` takes a country.
pub(crate) global IRN: u32 = 0x49524e;
pub(crate) global PRK: u32 = 0x50524b;

/// The identifier of a passport in the contract.
pub(crate) global IDENTITY: Field = 0x1d;

/// The domain of the contract in these tests, unless a test sets another.
pub(crate) global DOMAIN: str<8> = "zk.money";

global SANCTIONS_ROOT: Field = 0x5a5a;
global OPRF_PK_HASH: Field = 0x6f707266;

/// The face match capsule of a strict face match from ZKPassport's iOS app: the root key, the environment, the app
/// id, the integrity key, the mode and the revocation root.
global FACE_MATCH: [Field; 6] =
    [APPLE_ROOT_KEY_HASH, APP_ATTEST_ENV_PRODUCTION as Field, IOS_APP_ID_HASH, 0, FACE_MATCH_MODE_STRICT as Field, 0];

// The proof capsule of an outer_count_7 proof: the vk, the proof, 13 public inputs and the circuits version.
global PUBLIC_INPUTS_START: u32 = VK_FIELDS + PROOF_FIELDS;
global PROOF_CAPSULE_LENGTH: u32 = PUBLIC_INPUTS_START + 14;

/// The public inputs of a zkPassport proof that these tests set.
pub(crate) struct Proof {
    pub(crate) date: u64,
    pub(crate) domain: Field,
    pub(crate) scope: Field,
    pub(crate) nationality_exclusion: Field,
    pub(crate) bound_to: AztecAddress,
    pub(crate) nullifier_type: u8,
    pub(crate) identity: Field,
    pub(crate) oprf_pk_hash: Field,
    pub(crate) verification_method: Field,
}

impl Proof {
    /// A proof that `issue` accepts for `user` under a policy that excludes North Korea. It is dated `date` and
    /// carries `identity`.
    pub(crate) fn new(user: AztecAddress, identity: Field, date: u64) -> Self {
        Proof {
            date,
            domain: scope_hash(DOMAIN),
            scope: scope_hash("verified-portal"),
            nationality_exclusion: nationality_exclusion_commitment(["PRK"]),
            bound_to: user,
            nullifier_type: NULLIFIER_TYPE_SALTED,
            identity,
            oprf_pk_hash: OPRF_PK_HASH,
            verification_method: VERIFICATION_METHOD_ICAO_CHIP,
        }
    }

    /// The proof capsule: the vk and the proof of the age fixture, then these public inputs and the fixture's
    /// circuits version. TXE does not run the recursive proof check, so the public inputs stand for a real proof.
    fn capsule(self) -> [Field; PROOF_CAPSULE_LENGTH] {
        let public_inputs = [
            AGE_FIXTURE_CERT_ROOT,
            AGE_FIXTURE_CIRCUIT_ROOT,
            self.date as Field,
            self.domain,
            self.scope,
            self.nationality_exclusion,
            bind_commitment(
                Option::some(self.bound_to.to_field()),
                TXE_CHAIN_ID,
                Option::none(),
            ),
            sanctions_commitment(SANCTIONS_ROOT, true),
            face_match_commitment(
                APPLE_ROOT_KEY_HASH,
                APP_ATTEST_ENV_PRODUCTION,
                IOS_APP_ID_HASH,
                0,
                FACE_MATCH_MODE_STRICT,
                0,
            ),
            self.nullifier_type as Field,
            self.identity,
            self.oprf_pk_hash,
            self.verification_method,
            AGE_FIXTURE_CIRCUIT_VERSION,
        ];

        let mut capsule = [0; PROOF_CAPSULE_LENGTH];
        for i in 0..PUBLIC_INPUTS_START {
            capsule[i] = AGE_FIXTURE_BLOB[i];
        }
        for i in 0..14 {
            capsule[PUBLIC_INPUTS_START + i] = public_inputs[i];
        }
        capsule
    }
}

/// `setup_service` for `DOMAIN`, without dev mode.
pub(crate) unconstrained fn setup() -> (TestEnvironment, AztecAddress, AztecAddress) {
    setup_service(scope_hash(DOMAIN), false)
}

/// The local network registry with the roots and the vk of the age fixture, a sanctions root and an OPRF key hash,
/// then the credentials contract for `domain` and `dev_mode`. Returns the contract and its admin. The time is `T0`,
/// past the registry's delay.
pub(crate) unconstrained fn setup_service(
    domain: Field,
    dev_mode: bool,
) -> (TestEnvironment, AztecAddress, AztecAddress) {
    let mut env = TestEnvironment::new();
    let _ = deploy_local_network_registry(&mut env, "@zkpassport_registry_contract/ZKPassportRegistry");
    seed_local_network_registry(
        &mut env,
        AGE_FIXTURE_CIRCUIT_VERSION,
        AGE_FIXTURE_CERT_ROOT,
        AGE_FIXTURE_CIRCUIT_ROOT,
        AGE_FIXTURE_VK_HASH,
        T0,
    );
    let registry = ZKPassportRegistry::at(LOCAL_NETWORK_REGISTRY_ADDRESS);
    let _ = env.call_public(
        LOCAL_NETWORK_REGISTRY_OPERATOR,
        registry.update_root(REGISTRY_SANCTIONS, SANCTIONS_ROOT, 0, T0),
    );
    let _ = env.call_public(LOCAL_NETWORK_REGISTRY_ADMIN, registry.set_oprf_pk_hash(OPRF_PK_HASH));
    env.mine_block_at(T0);

    let admin = env.create_light_account();
    let credentials = env.deploy("ZkPassportCredentials").with_public_initializer(
        admin,
        ZkPassportCredentials::interface().constructor(admin, domain, dev_mode, LOCAL_NETWORK_REGISTRY_ADDRESS),
    );
    (env, credentials, admin)
}

/// `codes` as `create_policy` takes a list: with zeros after the last code.
pub(crate) fn countries<let N: u32>(codes: [u32; N]) -> [u32; MAX_EXCLUDED_COUNTRIES] {
    let mut list = [0; MAX_EXCLUDED_COUNTRIES];
    for i in 0..N {
        list[i] = codes[i];
    }
    list
}

/// Creates policy `policy_id`, which excludes North Korea, with the rule of one account per passport. Policy ids count
/// up from 0.
pub(crate) unconstrained fn create_policy(
    env: TestEnvironment,
    credentials: AztecAddress,
    admin: AztecAddress,
    policy_id: u32,
    duration: u64,
    binding_period: u64,
    identity_namespace: Field,
) {
    env.call_public(
        admin,
        ZkPassportCredentials::at(credentials).create_policy(
            policy_id,
            duration,
            true,
            binding_period,
            identity_namespace,
            countries([PRK]),
        ),
    );
}

/// `setup`, then policy 0 with a duration and a binding period of `PERIOD`, and an account.
pub(crate) unconstrained fn setup_with_policy() -> (TestEnvironment, AztecAddress, AztecAddress) {
    setup_service_with_policy(scope_hash(DOMAIN), false)
}

/// `setup_service`, then policy 0 with a duration and a binding period of `PERIOD`, and an account.
pub(crate) unconstrained fn setup_service_with_policy(
    domain: Field,
    dev_mode: bool,
) -> (TestEnvironment, AztecAddress, AztecAddress) {
    let (mut env, credentials, admin) = setup_service(domain, dev_mode);
    create_policy(env, credentials, admin, 0, PERIOD, PERIOD, NAMESPACE);
    let user = env.create_light_account();
    (env, credentials, user)
}

/// Stores a capsule for `issue`, as the PXE of `user` holds it.
pub(crate) unconstrained fn store_capsule<T>(
    env: TestEnvironment,
    credentials: AztecAddress,
    user: AztecAddress,
    slot: Field,
    capsule: T,
)
where
    T: Serialize,
{
    env.utility_context_at(credentials, |_| { capsules::store(credentials, slot, capsule, user); });
}

pub(crate) unconstrained fn store_proof_capsule(
    env: TestEnvironment,
    credentials: AztecAddress,
    user: AztecAddress,
    proof: Proof,
) {
    store_capsule(env, credentials, user, PROOF_CAPSULE_SLOT, proof.capsule());
}

pub(crate) unconstrained fn store_sanctions_capsule(
    env: TestEnvironment,
    credentials: AztecAddress,
    user: AztecAddress,
) {
    store_capsule(
        env,
        credentials,
        user,
        SANCTIONS_CAPSULE_SLOT,
        SANCTIONS_ROOT,
    );
}

pub(crate) unconstrained fn store_face_match_capsule(
    env: TestEnvironment,
    credentials: AztecAddress,
    user: AztecAddress,
) {
    store_capsule(env, credentials, user, FACE_MATCH_CAPSULE_SLOT, FACE_MATCH);
}

/// Stores the three capsules that `issue` reads for `user`.
pub(crate) unconstrained fn store_capsules(
    env: TestEnvironment,
    credentials: AztecAddress,
    user: AztecAddress,
    proof: Proof,
) {
    store_proof_capsule(env, credentials, user, proof);
    store_sanctions_capsule(env, credentials, user);
    store_face_match_capsule(env, credentials, user);
}

/// `user` sends `issue` for itself, with `proof`.
pub(crate) unconstrained fn issue(
    env: TestEnvironment,
    credentials: AztecAddress,
    user: AztecAddress,
    policy_id: u32,
    proof: Proof,
) {
    store_capsules(env, credentials, user, proof);
    env.call_private(user, ZkPassportCredentials::at(credentials).issue(user, policy_id));
}

/// The latest expiry of the credentials that `user` holds for `policy_id`, or 0.
pub(crate) unconstrained fn valid_until(
    env: TestEnvironment,
    credentials: AztecAddress,
    user: AztecAddress,
    policy_id: u32,
) -> u64 {
    env.execute_utility(ZkPassportCredentials::at(credentials).valid_until(user, policy_id))
}

/// The number of nullifiers that the last transaction pushed, without the one that each transaction has.
pub(crate) unconstrained fn pushed_nullifiers() -> u32 {
    get_last_tx_effects().nullifiers.len() - 1
}

/// `sender` sends one transaction in which a contract calls `issue(user, 0)` for each of `users`, in their order.
/// The transaction can read the capsules, the keys and the notes of `users`.
pub(crate) unconstrained fn issue_twice_in_one_transaction(
    env: &mut TestEnvironment,
    credentials: AztecAddress,
    sender: AztecAddress,
    users: [AztecAddress; 2],
) {
    let dispatcher = env
        .deploy("../credentials_dispatch_test_contract@credentials_dispatch_test_contract/CredentialsDispatchTest")
        .without_initializer();
    env.call_private_opts(
        sender,
        CallPrivateOptions::new().with_additional_scopes(users),
        PrivateCall::<_, _, ()>::new(
            dispatcher,
            comptime { FunctionSelector::from_signature("issue_twice((Field),[(Field);2],u32)") },
            "issue_twice",
            [credentials.to_field(), users[0].to_field(), users[1].to_field(), 0],
        ),
    );
}
