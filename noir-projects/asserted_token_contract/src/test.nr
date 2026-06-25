use crate::AssertedToken;
use aztec::{
    protocol::address::{AztecAddress, EthAddress},
    test::helpers::test_environment::TestEnvironment,
};

// One base unit over `CAP` (oxide_lib::constants).
global OVER_CAP: u128 = 2_500_000_000_000_000_000_001;

// Returns (env, token, alice, bob).
unconstrained fn setup() -> (TestEnvironment, AztecAddress, AztecAddress, AztecAddress) {
    let mut env = TestEnvironment::new();
    let deployer = env.create_light_account();
    let alice = env.create_light_account();
    let bob = env.create_light_account();

    // The portal address is irrelevant: the cap assert fires before `withdraw` reads it and `transfer` never touches it.
    let token = env.deploy("AssertedToken").with_public_initializer(
        deployer,
        AssertedToken::interface().constructor(
            EthAddress::zero(),
            "AssertedToken                  ",
            "ATKN                           ",
            18,
        ),
    );

    (env, token, alice, bob)
}

#[test(should_fail_with = "amount exceeds per-tx cap")]
unconstrained fn transfer_over_cap_is_rejected() {
    let (env, token, alice, bob) = setup();
    let _ = env.call_private(
        alice,
        AssertedToken::at(token).transfer_private_to_private(alice, bob, OVER_CAP, 0),
    );
}

#[test(should_fail_with = "amount exceeds cap")]
unconstrained fn withdraw_over_cap_is_rejected() {
    let (env, token, alice, _bob) = setup();
    let _ = env.call_private(
        alice,
        AssertedToken::at(token).withdraw(alice, EthAddress::zero(), OVER_CAP, 0, 0),
    );
}
