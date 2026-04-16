pub mod config;
pub mod content_hash;

use aztec::macros::aztec;

#[aztec]
pub contract OxideBridge {
    use crate::config::Config;
    use crate::content_hash::{
        CONSTANT_SECRET, compute_stealth_recipient_hash, get_claim_content_hash,
        get_withdraw_content_hash,
    };

    use aztec::{
        messages::message_delivery::MessageDelivery,
        protocol::address::{AztecAddress, EthAddress},
        state_vars::{Owned, PublicImmutable},
    };

    use aztec::macros::{
        functions::{external, initializer, view},
        storage::storage,
    };

    use balance_set::BalanceSet;

    #[storage]
    struct Storage<Context> {
        config: PublicImmutable<Config, Context>,
        balances: Owned<BalanceSet<Context>, Context>,
    }

    #[external("public")]
    #[initializer]
    fn constructor(admin: AztecAddress, portal: EthAddress, l1_chain_id: Field) {
        self.storage.config.initialize(Config { admin, portal, l1_chain_id });
    }

    #[external("public")]
    #[view]
    fn get_config() -> Config {
        self.storage.config.read()
    }

    // Consumes one L1 -> L2 claim message and credits `amount` into `recipient`'s
    // private balance. The caller must know `shared_secret` - the L1 depositor
    // derived `recipientHash` from the same shared_secret, so supplying the wrong
    // one produces a content hash that does not match any message in the inbox and
    // the `consume_l1_to_l2_message` call below reverts.
    //
    // TEE_SEAM: Phase 5 will extend this signature with (tee_sig, notes_hash, exits_hash),
    // add a signature check between `consume_l1_to_l2_message` and the balance
    // increase, emit `Claimed { tee_sig }`, and enqueue `_yeet(notes_hash, exits_hash)`
    // as a tail. Keep the straight-line body below intact so that wiring is additive.
    #[external("private")]
    fn claim(
        recipient: AztecAddress,
        amount: u128,
        shared_secret: Field,
        message_leaf_index: Field,
    ) {
        let config = self.storage.config.read();

        let recipient_hash = compute_stealth_recipient_hash(
            shared_secret,
            recipient,
            config.portal,
            config.l1_chain_id,
        );

        let content_hash = get_claim_content_hash(recipient_hash, amount);

        self.context.consume_l1_to_l2_message(
            content_hash,
            CONSTANT_SECRET,
            config.portal,
            message_leaf_index,
        );

        self.storage.balances.at(recipient).add(amount).deliver(MessageDelivery.ONCHAIN_CONSTRAINED);
    }

    // Debits `amount` from `from`'s private balance and emits an L2 -> L1 message the
    // Phase 4 Portal will consume. The caller's PXE must own enough notes under `from`
    // to cover `amount` - BalanceSet::sub will fail to find spendable notes otherwise.
    //
    // TEE_SEAM: Phase 5 will extend the signature with (tee_sig, notes_hash, exits_hash),
    // check the TEE signature between the `sub` and the `message_portal` call, emit a
    // `Withdrawn { tee_sig }` event, and enqueue `_yeet(notes_hash, exits_hash)`. The
    // current straight-line body is intentionally minimal so that wiring is additive.
    #[external("private")]
    fn withdraw(from: AztecAddress, l1_recipient: EthAddress, amount: u128) {
        let config = self.storage.config.read();

        self.storage.balances.at(from).sub(amount).deliver(MessageDelivery.ONCHAIN_CONSTRAINED);

        let content_hash = get_withdraw_content_hash(l1_recipient, amount);
        self.context.message_portal(config.portal, content_hash);
    }

    #[external("utility")]
    unconstrained fn balance_of_private(owner: AztecAddress) -> u128 {
        self.storage.balances.at(owner).balance_of()
    }

    // TEE_SEAM: Phase 5 extension points. Search this file for `TEE_SEAM` to find all
    // the hooks that need to grow with the TEE wiring.
    //
    // 1. `claim` signature gains three trailing params:
    //      tee_sig: [Field; N], notes_hash: Field, exits_hash: Field.
    // 2. Between `consume_l1_to_l2_message` and the balance `add`, insert a TEE signature
    //    check over `(recipient, amount, notes_hash, exits_hash)` using the registry key
    //    baked into `Config` by the Phase 5 initializer.
    // 3. Emit a `Claimed { tee_sig, notes_hash, exits_hash }` event so the off-chain
    //    settlement pipeline can match the claim to its TEE attestation.
    // 4. Enqueue a public `_yeet(notes_hash, exits_hash)` tail that forwards the digests
    //    to the L1-bound outbox (Phase 4 withdrawal path depends on this shape).
    //
    // The straight-line body above is intentionally minimal so wiring is additive, not a
    // rewrite. Do not move the `consume_l1_to_l2_message -> balances.add` ordering.
}
