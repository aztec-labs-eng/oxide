use crate::DepositAuth;
use aztec::{
    context::calls::PrivateCall,
    protocol::{abis::function_selector::FunctionSelector, address::{AztecAddress, EthAddress}, traits::FromField},
    test::helpers::test_environment::TestEnvironment,
};

/// The policy of tier 0.
pub global POLICY_A: u128 = 7;
/// The policy of tier 1.
pub global POLICY_B: u128 = 9;
pub global EXPIRY: u64 = 1_798_761_600;
pub global SALT: Field = 0x5a17;

pub unconstrained fn portal_a() -> EthAddress {
    EthAddress::from_field(0xaa)
}

pub unconstrained fn portal_b() -> EthAddress {
    EthAddress::from_field(0xbb)
}

pub unconstrained fn depositor() -> EthAddress {
    EthAddress::from_field(0xd0)
}

pub struct Setup {
    pub env: TestEnvironment,
    pub deposit_auth: AztecAddress,
    pub credentials: AztecAddress,
    pub owner: AztecAddress,
    /// The account that the authorizations are for.
    pub user: AztecAddress,
    /// An account that is not the owner and not `user`.
    pub other: AztecAddress,
}

/// Deploys `DepositAuth` and a stub credentials contract, and adds tier 0 for `POLICY_A` and tier 1 for `POLICY_B`.
/// No account holds a credential and no limit is set.
pub unconstrained fn setup() -> Setup {
    let mut env = TestEnvironment::new();
    let owner = env.create_light_account();
    let user = env.create_light_account();
    let other = env.create_light_account();
    let credentials =
        env.deploy("../stub_credentials_contract@stub_credentials_contract/StubCredentials").without_initializer();
    let deposit_auth =
        env.deploy("DepositAuth").with_public_initializer(owner, DepositAuth::interface().constructor(owner));

    env.call_public(
        owner,
        DepositAuth::at(deposit_auth).add_tier(0, DepositAuth::Tier { credentials, policy_id: POLICY_A }),
    );
    env.call_public(
        owner,
        DepositAuth::at(deposit_auth).add_tier(1, DepositAuth::Tier { credentials, policy_id: POLICY_B }),
    );

    Setup { env, deposit_auth, credentials, owner, user, other }
}

/// Stores a credential for `holder` in the stub credentials contract. The contracts share no crate, so the call
/// names the function by its signature.
pub unconstrained fn issue(s: Setup, holder: AztecAddress, policy_id: u128, held_until: u64) {
    s.env.call_private(
        holder,
        PrivateCall::<_, _, ()>::new(
            s.credentials,
            comptime { FunctionSelector::from_signature("issue(u128,u64)") },
            "issue",
            [policy_id as Field, held_until as Field],
        ),
    );
}

pub unconstrained fn set_limit(s: Setup, tier: u32, portal: EthAddress, cap: u128) {
    s.env.call_public(s.owner, DepositAuth::at(s.deposit_auth).set_limit(tier, portal, cap));
}
