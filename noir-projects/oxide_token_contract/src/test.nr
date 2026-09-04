use crate::OxideToken;
use crate::randomness::OXIDE_TOKEN_SEED_CAPSULE_SLOT;
use aztec::{
    messages::logs::event::MAX_EVENT_SERIALIZED_LEN,
    oracle::capsules,
    protocol::{
        address::{AztecAddress, EthAddress},
        hash::compute_siloed_private_log_first_field,
        traits::{FromField, Serialize},
    },
    test::helpers::{
        authwit::add_private_authwit_from_call,
        test_environment::{CallPrivateOptions, TestEnvironment},
        txe_oracles,
    },
};
use oxide_lib::constants::TX_AMOUNT_CAP;

global TRANSFER_META_LEN: u32 = OxideToken::TRANSFER_META_LEN;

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
    let _ =
        env.call_private(alice, OxideToken::at(token).withdraw(alice, EthAddress::from_field(1), OVER_CAP, 0, 0, 0));
}

#[test(should_fail_with = "withdraw recipient zero")]
unconstrained fn withdraw_zero_recipient_is_rejected() {
    let (env, token, alice, _bob) = setup();
    let _ = env.call_private(alice, OxideToken::at(token).withdraw(alice, EthAddress::zero(), 1, 0, 0, 0));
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
    let call = OxideToken::at(token).withdraw(alice, EthAddress::from_field(1), 100, 0, 0, 1);
    add_private_authwit_from_call(env, alice, bob, call);
    let _ = env.call_private_opts(bob, CallPrivateOptions::new().with_additional_scopes([alice]), call);
}

#[test(should_fail_with = "Unknown auth witness for message hash")]
unconstrained fn withdraw_on_behalf_of_other_without_authwit() {
    let (env, token, alice, bob) = setup_with_authwit_account();
    let call = OxideToken::at(token).withdraw(alice, EthAddress::from_field(1), 100, 0, 0, 1);
    let _ = env.call_private_opts(bob, CallPrivateOptions::new().with_additional_scopes([alice]), call);
}
// ── FirstContact ───────────────────────────────────────────────────────────────────────────────────

// Pins the event wire format, the serialization a rebuilding wallet decodes from `getPrivateEvents`, the way
// `transfer_event_serialized_format` does for `Transfer`. The event is one address and must stay one.
#[test]
fn first_contact_event_serialized_format() {
    assert_eq(OxideToken::FirstContact { to: AztecAddress::from_field(7) }.serialize(), [7]);
}

/// The randomness seed capsule a client always attaches, which every note a transfer creates draws from
/// (`next_randomness` unwraps it, so a transfer without one aborts). Capsule writes are utility oracles, so they run
/// inside a utility context.
unconstrained fn store_randomness_seed(env: TestEnvironment, token: AztecAddress) {
    env.utility_context_at(token, |_ctx| {
        capsules::store(
            token,
            OXIDE_TOKEN_SEED_CAPSULE_SLOT,
            0x5eed,
            AztecAddress::zero(),
        )
    });
}

// The registry holds no handshake for a pair that has never messaged, and the utility says so rather than failing or
// inventing a secret. This is the entry point a rebuilding wallet calls for each counterparty a FirstContact names,
// so "none" has to be a legible answer.
#[test]
unconstrained fn handshake_secret_is_none_for_a_pair_that_never_handshaked() {
    let (env, token, alice, bob) = setup();
    assert(env.execute_utility(OxideToken::at(token).handshake_secret(alice, bob)).is_none());
}

// FirstContact is what a wallet rebuilt from its keys finds its sent transfers by, so a transfer to a counterparty
// the registry holds no handshake for must actually carry one. The event's payload cannot be read back here (the
// TXE's event helpers are private to aztec-nr), so this counts the logs the transfer emits against a self-transfer,
// which takes the `from != to` branch and emits no FirstContact: the difference is the event.
//
// A zero-amount transfer runs the whole emission path without a balance, which TXE has no deposit machinery to
// provide.
#[test]
unconstrained fn a_transfer_to_a_new_counterparty_emits_one_more_log_than_a_self_transfer() {
    let (env, token, alice, bob) = setup();
    store_randomness_seed(env, token);

    let _ = env.call_private(alice, OxideToken::at(token).transfer(alice, alice, 0, [0; TRANSFER_META_LEN], 0));
    let self_transfer = txe_oracles::get_last_tx_effects().private_logs.len();

    let _ = env.call_private(alice, OxideToken::at(token).transfer(alice, bob, 0, [0; TRANSFER_META_LEN], 0));
    let to_bob = txe_oracles::get_last_tx_effects().private_logs.len();

    assert_eq(to_bob, self_transfer + 1);
}

// ── Transfer-key nonce escrow ──────────────────────────────────────────────────────────────────────

global ESCROW_NONCE: Field = 0x0123456789abcdef;

// Pins the capsule slot cross-language: oxide-client derives the same slot with
// sha256ToField('OXIDE_TOKEN::TRANSFER_KEY_NONCE') and pins it to this same literal (capsules.test.ts), so a drift in
// either derivation fails its own suite instead of silently publishing nothing.
#[test]
fn transfer_key_nonce_capsule_slot_is_pinned() {
    assert_eq(
        OxideToken::OXIDE_TOKEN_TRANSFER_KEY_NONCE_SLOT,
        0x00fdde26fd9032499f7289e3ce9dba9fbe070290730139a141db2b8fef52bec4,
    );
}

// Pins the protocol's siloing of a private log's first field. The escrow rests on the sender precomputing the
// published field from the contract address and the nonce, so this literal is the one aztec.js's
// computeSiloedPrivateLogFirstField returns for the same inputs. The pin lives here rather than beside the client's
// own, because the barretenberg WASM that computes it cannot run under oxide-client's jest setup.
#[test]
fn siloed_private_log_first_field_is_pinned() {
    assert_eq(
        compute_siloed_private_log_first_field(AztecAddress::from_field(1), 2),
        0x07fa8f6e4f1e6351059fd84f8fac6780bf330ea688fee486f5a8caaf33abbe1d,
    );
}

/// Attaches the capsules a client puts in before a transfer: the randomness seed every created note draws from,
/// and optionally the transfer-key nonce whose publication is under test.
unconstrained fn store_transfer_capsules(env: TestEnvironment, token: AztecAddress, nonce: Option<Field>) {
    store_randomness_seed(env, token);
    if nonce.is_some() {
        env.utility_context_at(token, |_ctx| {
            capsules::store(
                token,
                OxideToken::OXIDE_TOKEN_TRANSFER_KEY_NONCE_SLOT,
                nonce.unwrap_unchecked(),
                AztecAddress::zero(),
            )
        });
    }
}

/// The single-field logs among a transaction's private logs. The escrow is the only log `transfer` emits with one
/// field (every other private log is a padded encrypted message), so this is how the tests pick it out.
unconstrained fn one_field_logs(logs: txe_oracles::TxPrivateLogs) -> BoundedVec<Field, 8> {
    let mut found = BoundedVec::new();
    for i in 0..logs.len() {
        let log = logs.get(i);
        if log.len() == 1 {
            found.push(log.get(0));
        }
    }
    found
}

// A zero-amount transfer runs the whole emission path without a balance, which TXE has no deposit machinery to
// provide; the escrow rides every transfer regardless of amount.
#[test]
unconstrained fn transfer_publishes_the_nonce_capsule_as_a_one_field_log() {
    let (env, token, alice, bob) = setup();
    store_transfer_capsules(env, token, Option::some(ESCROW_NONCE));
    let _ = env.call_private(alice, OxideToken::at(token).transfer(alice, bob, 0, [0; TRANSFER_META_LEN], 0));
    let escrows = one_field_logs(txe_oracles::get_last_tx_effects().private_logs);
    assert_eq(escrows.len(), 1);
    // The protocol publishes a private log's first field siloed with the contract address, so what lands on chain is
    // this hash of the nonce, which the wallet can compute in advance.
    assert_eq(escrows.get(0), compute_siloed_private_log_first_field(token, ESCROW_NONCE));
}

#[test]
unconstrained fn transfer_without_a_nonce_capsule_publishes_no_escrow_log() {
    let (env, token, alice, bob) = setup();
    store_transfer_capsules(env, token, Option::none());
    let _ = env.call_private(alice, OxideToken::at(token).transfer(alice, bob, 0, [0; TRANSFER_META_LEN], 0));
    assert_eq(one_field_logs(txe_oracles::get_last_tx_effects().private_logs).len(), 0);
}

// A self-transfer needs no escrow: the Transfer event already reaches the sender's own account.
#[test]
unconstrained fn self_transfer_publishes_no_escrow_log() {
    let (env, token, alice, _bob) = setup();
    store_transfer_capsules(env, token, Option::some(ESCROW_NONCE));
    let _ = env.call_private(alice, OxideToken::at(token).transfer(alice, alice, 0, [0; TRANSFER_META_LEN], 0));
    assert_eq(one_field_logs(txe_oracles::get_last_tx_effects().private_logs).len(), 0);
}

// Zero is the sentinel the contract reads as "no escrow", and a capsule can carry it as easily as a missing capsule
// can imply it. A client that computes a zero nonce gets the same silence as one that attaches nothing, so both
// paths are held to that behaviour rather than only the missing capsule being covered.
#[test]
unconstrained fn transfer_with_a_zero_nonce_publishes_no_escrow_log() {
    let (env, token, alice, bob) = setup();
    store_transfer_capsules(env, token, Option::some(0));
    let _ = env.call_private(alice, OxideToken::at(token).transfer(alice, bob, 0, [0; TRANSFER_META_LEN], 0));
    assert_eq(one_field_logs(txe_oracles::get_last_tx_effects().private_logs).len(), 0);
}

// What makes the escrow safe to publish is that it is unlinkable: the field is the nonce siloed with the contract, so
// a different nonce publishes a different field, and neither field is a nonce a reader could pair with anything else.
// A constant here would have marked every transfer of this token on chain.
#[test]
unconstrained fn a_different_nonce_publishes_a_different_field_and_never_the_nonce_itself() {
    let (env, token, alice, bob) = setup();
    let other_nonce = ESCROW_NONCE + 1;

    store_transfer_capsules(env, token, Option::some(ESCROW_NONCE));
    let _ = env.call_private(alice, OxideToken::at(token).transfer(alice, bob, 0, [0; TRANSFER_META_LEN], 0));
    let first = one_field_logs(txe_oracles::get_last_tx_effects().private_logs).get(0);

    store_transfer_capsules(env, token, Option::some(other_nonce));
    let _ = env.call_private(alice, OxideToken::at(token).transfer(alice, bob, 0, [0; TRANSFER_META_LEN], 0));
    let second = one_field_logs(txe_oracles::get_last_tx_effects().private_logs).get(0);

    assert(first != second, "two nonces published the same field");
    assert(first != ESCROW_NONCE, "the raw nonce reached the chain");
    assert(second != other_nonce, "the raw nonce reached the chain");
}

// The escrow is additive: it buys the sender its key back for one more private log, and displaces none of the logs a
// transfer already emits (the recipient's note and Transfer event, the sender's FirstContact). Two transfers that
// differ only in the nonce capsule, so the difference in the count is the escrow and nothing else. They go to
// different recipients because the counts must stay comparable: the sender has never handshaked with either, so both
// carry a FirstContact.
#[test]
unconstrained fn the_escrow_costs_exactly_one_extra_private_log() {
    let (mut env, token, alice, bob) = setup();
    let carol = env.create_light_account();

    store_transfer_capsules(env, token, Option::none());
    let _ = env.call_private(alice, OxideToken::at(token).transfer(alice, bob, 0, [0; TRANSFER_META_LEN], 0));
    let without = txe_oracles::get_last_tx_effects().private_logs.len();

    store_transfer_capsules(env, token, Option::some(ESCROW_NONCE));
    let _ = env.call_private(alice, OxideToken::at(token).transfer(alice, carol, 0, [0; TRANSFER_META_LEN], 0));
    let with = txe_oracles::get_last_tx_effects().private_logs.len();

    assert_eq(with, without + 1);
}
