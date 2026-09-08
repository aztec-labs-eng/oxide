use crate::OxideToken;
use aztec::{
    messages::logs::event::MAX_EVENT_SERIALIZED_LEN,
    protocol::{address::{AztecAddress, EthAddress}, traits::{FromField, Serialize}},
    test::helpers::{authwit::add_private_authwit_from_call, test_environment::{CallPrivateOptions, TestEnvironment}},
};
use oxide_lib::constants::TX_AMOUNT_CAP;

global TRANSFER_META_LEN: u32 = OxideToken::TRANSFER_META_LEN;
global WITHDRAW_META_LEN: u32 = OxideToken::WITHDRAW_META_LEN;

global OVER_CAP: u128 = TX_AMOUNT_CAP + 1;

// Meta must exactly fill the free capacity of the event's private log: any less wastes padding, any more would not
// compile (aztec-nr statically rejects oversized private events). Guards the base-field count baked into the
// TRANSFER_META_LEN derivation: if from/to/amount ever serialize to something other than 3 fields, this fails.
#[test]
fn transfer_event_fills_private_event_capacity() {
    assert_eq(<OxideToken::Transfer as Serialize>::N, MAX_EVENT_SERIALIZED_LEN);
}

// Pins the event wire format: the serialization recipients decode from `getPrivateEvents`. Hardcodes today's 7-field
// meta, so a protocol change that resizes the capacity surfaces here as a deliberate edit.
#[test]
fn transfer_event_serialized_format() {
    let event = OxideToken::Transfer {
        from: AztecAddress::from_field(1),
        to: AztecAddress::from_field(2),
        amount: 3,
        meta: [4, 5, 6, 7, 8, 9, 10],
    };
    assert_eq(event.serialize(), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
}

#[test]
fn withdraw_event_fills_private_event_capacity() {
    assert_eq(<OxideToken::Withdraw as Serialize>::N, MAX_EVENT_SERIALIZED_LEN);
}

#[test]
fn withdraw_event_serialized_format() {
    let event = OxideToken::Withdraw {
        from: AztecAddress::from_field(1),
        l1_recipient: EthAddress::from_field(2),
        amount: 3,
        meta: [4, 5, 6, 7, 8, 9, 10],
    };
    assert_eq(event.serialize(), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
}

unconstrained fn setup() -> (TestEnvironment, AztecAddress, AztecAddress, AztecAddress) {
    let mut env = TestEnvironment::new();
    let deployer = env.create_light_account();
    let alice = env.create_light_account();
    let bob = env.create_light_account();

    // The portal address is irrelevant: the cap assert fires before `withdraw` reads it and `transfer` never touches it.
    let token = env.deploy("OxideToken").with_public_initializer(
        deployer,
        OxideToken::interface().constructor(
            EthAddress::zero(),
            "OxideToken                     ",
            "ATKN                           ",
            18,
        ),
    );

    (env, token, alice, bob)
}

// Like `setup`, but `alice` is a real account contract so her account can validate authwits.
unconstrained fn setup_with_authwit_account() -> (TestEnvironment, AztecAddress, AztecAddress, AztecAddress) {
    let mut env = TestEnvironment::new();
    let deployer = env.create_light_account();
    let alice = env.create_contract_account();
    let bob = env.create_light_account();

    let token = env.deploy("OxideToken").with_public_initializer(
        deployer,
        OxideToken::interface().constructor(
            EthAddress::zero(),
            "OxideToken                     ",
            "ATKN                           ",
            18,
        ),
    );

    (env, token, alice, bob)
}

#[test(should_fail_with = "amount exceeds per-tx cap")]
unconstrained fn transfer_over_cap_is_rejected() {
    let (env, token, alice, bob) = setup();
    let _ = env.call_private(alice, OxideToken::at(token).transfer(alice, bob, OVER_CAP, [0; TRANSFER_META_LEN], 0));
}

#[test(should_fail_with = "amount exceeds cap")]
unconstrained fn withdraw_over_cap_is_rejected() {
    let (env, token, alice, _bob) = setup();
    let _ = env.call_private(
        alice,
        OxideToken::at(token).withdraw(alice, EthAddress::from_field(1), OVER_CAP, 0, 0, [0; WITHDRAW_META_LEN], 0),
    );
}

#[test(should_fail_with = "withdraw recipient zero")]
unconstrained fn withdraw_zero_recipient_is_rejected() {
    let (env, token, alice, _bob) = setup();
    let _ = env.call_private(
        alice,
        OxideToken::at(token).withdraw(alice, EthAddress::zero(), 1, 0, 0, [0; WITHDRAW_META_LEN], 0),
    );
}

// A valid authwit failing on "Balance too low" proves the authwit check passed: the balance subtraction runs after it.
#[test(should_fail_with = "Balance too low")]
unconstrained fn transfer_on_behalf_of_other_with_authwit() {
    let (env, token, alice, bob) = setup_with_authwit_account();
    // Nonzero meta so the authwit hash provably covers it.
    let call = OxideToken::at(token).transfer(alice, bob, 100, [1, 2, 3, 4, 5, 6, 7], 1);
    add_private_authwit_from_call(env, alice, bob, call);
    // Scope alice in so her account contract can read its signing-key note when validating the authwit.
    let _ = env.call_private_opts(bob, CallPrivateOptions::new().with_additional_scopes([alice]), call);
}

#[test(should_fail_with = "Unknown auth witness for message hash")]
unconstrained fn transfer_on_behalf_of_other_without_authwit() {
    let (env, token, alice, bob) = setup_with_authwit_account();
    let call = OxideToken::at(token).transfer(alice, bob, 100, [0; TRANSFER_META_LEN], 1);
    let _ = env.call_private_opts(bob, CallPrivateOptions::new().with_additional_scopes([alice]), call);
}

#[test(should_fail_with = "Invalid authwit nonce")]
unconstrained fn transfer_self_with_nonzero_nonce_is_rejected() {
    let (env, token, alice, bob) = setup();
    let _ = env.call_private(alice, OxideToken::at(token).transfer(alice, bob, 1, [0; TRANSFER_META_LEN], 1));
}

#[test(should_fail_with = "Balance too low")]
unconstrained fn withdraw_on_behalf_of_other_with_authwit() {
    let (env, token, alice, bob) = setup_with_authwit_account();
    let call = OxideToken::at(token).withdraw(alice, EthAddress::from_field(1), 100, 0, 0, [0; WITHDRAW_META_LEN], 1);
    add_private_authwit_from_call(env, alice, bob, call);
    let _ = env.call_private_opts(bob, CallPrivateOptions::new().with_additional_scopes([alice]), call);
}

#[test(should_fail_with = "Unknown auth witness for message hash")]
unconstrained fn withdraw_on_behalf_of_other_without_authwit() {
    let (env, token, alice, bob) = setup_with_authwit_account();
    let call = OxideToken::at(token).withdraw(alice, EthAddress::from_field(1), 100, 0, 0, [0; WITHDRAW_META_LEN], 1);
    let _ = env.call_private_opts(bob, CallPrivateOptions::new().with_additional_scopes([alice]), call);
}
