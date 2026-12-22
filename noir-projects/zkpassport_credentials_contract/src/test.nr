mod admin;
mod ban;
mod edits;
mod issue;
mod owner_issue;
mod policies;
mod reads;
mod uniqueness;

use crate::{policy::{compute_policy_id, policy_scope_hash}, ZkPassportCredentials};
use aztec::{
    context::calls::PrivateCall,
    oracle::capsules,
    protocol::{abis::function_selector::FunctionSelector, address::AztecAddress, traits::{FromField, ToField}},
    test::helpers::{test_environment::{CallPrivateOptions, TestEnvironment}, txe_oracles::get_last_tx_effects},
};
use zkpassport_policy_evaluator_interface::{PROOF_KIND_GOVERNMENT_SIGNED, REQUIREMENTS_WORDS};

pub(crate) global DAY: u64 = 86400;

/// The duration of `Terms::new`.
pub(crate) global DURATION: u64 = 30 * DAY;

/// 2050-01-01. Each test starts at this time.
pub(crate) global T0: u64 = 29220 * DAY;

pub(crate) global DOMAIN: Field = 0xd0;

/// The identifier of a passport.
pub(crate) global IDENTITY: Field = 0x1d;

/// The first word of the requirements, which `MockPolicyEvaluator` compiles to the first check.
pub(crate) global CHECK: u128 = 0xc4;

pub(crate) global METADATA_URL: [Field; 4] = [1, 2, 3, 4];

/// The arguments of `create_policy` that the tests change.
pub(crate) struct Terms {
    pub(crate) check: u128,
    pub(crate) accepts_kind_2: bool,
    pub(crate) duration: u64,
    pub(crate) enforce_uniqueness: bool,
    pub(crate) owner_issuable: bool,
    pub(crate) owner_bannable: bool,
    pub(crate) owner_editable: bool,
}

impl Terms {
    /// A policy with the rule of one account per passport, and without powers for its owner.
    pub(crate) fn new() -> Self {
        Terms {
            check: CHECK,
            accepts_kind_2: false,
            duration: DURATION,
            enforce_uniqueness: true,
            owner_issuable: false,
            owner_bannable: false,
            owner_editable: false,
        }
    }

    pub(crate) fn requirements(self) -> [u128; REQUIREMENTS_WORDS] {
        let mut requirements = [0; REQUIREMENTS_WORDS];
        requirements[0] = self.check;
        requirements[1] = self.accepts_kind_2 as u128;
        requirements
    }
}

/// A proof of `MockPolicyEvaluator`.
pub(crate) struct Proof {
    pub(crate) identity: Field,
    pub(crate) date: u64,
    pub(crate) domain: Field,
    pub(crate) enforce_uniqueness: bool,
}

impl Proof {
    pub(crate) fn new(identity: Field, date: u64) -> Self {
        Proof { identity, date, domain: DOMAIN, enforce_uniqueness: true }
    }
}

pub(crate) struct Setup {
    pub(crate) env: TestEnvironment,
    pub(crate) credentials: AztecAddress,
    pub(crate) evaluator: AztecAddress,
    pub(crate) admin: AztecAddress,
    /// An account that is not the admin. It owns the policies.
    pub(crate) owner: AztecAddress,
    pub(crate) user: AztecAddress,
}

pub(crate) unconstrained fn setup() -> Setup {
    let mut env = TestEnvironment::new();
    env.mine_block_at(T0);
    let admin = env.create_light_account();
    let owner = env.create_light_account();
    let user = env.create_light_account();
    let evaluator = deploy_evaluator(env);
    let credentials = env.deploy("ZkPassportCredentials").with_public_initializer(
        admin,
        ZkPassportCredentials::interface().constructor(DOMAIN, admin, evaluator),
    );
    Setup { env, credentials, evaluator, admin, owner, user }
}

pub(crate) unconstrained fn deploy_evaluator(env: TestEnvironment) -> AztecAddress {
    let mut env = env;
    env
        .deploy("../mock_policy_evaluator_contract@mock_policy_evaluator_contract/MockPolicyEvaluator")
        .without_initializer()
}

/// `setup`, then the policy of `Terms::new`.
pub(crate) unconstrained fn setup_with_policy() -> (Setup, u128) {
    let s = setup();
    (s, s.create_policy(1, Terms::new()))
}

impl Setup {
    pub(crate) fn target(self) -> ZkPassportCredentials::ZkPassportCredentials {
        ZkPassportCredentials::at(self.credentials)
    }

    /// `owner` creates a policy.
    pub(crate) unconstrained fn create_policy(self, salt: u128, terms: Terms) -> u128 {
        self.env.call_public(
            self.owner,
            self.target().create_policy(
                salt,
                terms.requirements(),
                terms.duration,
                METADATA_URL,
                terms.enforce_uniqueness,
                terms.owner_issuable,
                terms.owner_bannable,
                terms.owner_editable,
            ),
        )
    }

    /// Stores `proof`, made for `policy_id` and `CHECK`, as the PXE of `user` holds it.
    pub(crate) unconstrained fn store_proof(self, user: AztecAddress, policy_id: u128, proof: Proof) {
        let capsule = [
            proof.identity,
            proof.date as Field,
            proof.domain,
            policy_scope_hash(policy_id),
            CHECK as Field,
            proof.enforce_uniqueness as Field,
        ];
        self.env.utility_context_at(self.evaluator, |_| { capsules::store(self.evaluator, 1, capsule, user); });
    }

    /// `user` sends `issue` for itself.
    pub(crate) unconstrained fn issue(self, user: AztecAddress, policy_id: u128, proof: Proof) {
        self.store_proof(user, policy_id, proof);
        self.env.call_private(user, self.target().issue(user, policy_id, PROOF_KIND_GOVERNMENT_SIGNED));
    }

    pub(crate) unconstrained fn held_until(self, user: AztecAddress, policy_id: u128) -> u64 {
        self.env.execute_utility(self.target().held_until(user, policy_id))
    }

    /// `sender` sends one transaction in which a contract calls `issue` for each of `users`, in their order. The
    /// transaction can read the capsules, the keys and the notes of `users`.
    pub(crate) unconstrained fn issue_twice_in_one_transaction(
        self,
        sender: AztecAddress,
        users: [AztecAddress; 2],
        policy_id: u128,
    ) {
        let mut env = self.env;
        let dispatcher = env
            .deploy("../credentials_dispatch_test_contract@credentials_dispatch_test_contract/CredentialsDispatchTest")
            .without_initializer();
        env.call_private_opts(
            sender,
            CallPrivateOptions::new().with_additional_scopes(users),
            PrivateCall::<_, _, ()>::new(
                dispatcher,
                comptime { FunctionSelector::from_signature("issue_twice((Field),[(Field);2],u128)") },
                "issue_twice",
                [self.credentials.to_field(), users[0].to_field(), users[1].to_field(), policy_id as Field],
            ),
        );
    }
}

/// The number of nullifiers that the last transaction pushed, without the one that each transaction has.
pub(crate) unconstrained fn pushed_nullifiers() -> u32 {
    get_last_tx_effects().nullifiers.len() - 1
}

/// Fixed values, which a client that computes an id or a scope must also give.
#[test]
unconstrained fn the_id_and_the_scope_of_a_policy_have_fixed_encodings() {
    let creator = AztecAddress::from_field(
        0x2cee46865852292c6e664f1ee81a6969abc7ac8792c12a32df9f339762d8107b,
    );
    let policy_id = compute_policy_id(creator, 1);

    assert_eq(policy_id, 103634584327435427068349701163234707865);
    assert_eq(
        crate::policy::policy_scope(policy_id),
        "0x000000000000000000000000000000004df74b80136e702b3cb0fe48a2954999",
    );
    assert_eq(policy_scope_hash(policy_id), 0x007239e4af146a897f827802a696573e71ebad4d1ffc7e58fd58264c5eec7e4b);
}
