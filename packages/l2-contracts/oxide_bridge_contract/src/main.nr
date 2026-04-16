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
        events::event,
        functions::{external, initializer, only_self, view},
        storage::storage,
    };

    use balance_set::BalanceSet;

    // Public tx-observable commitment to the approved note set and exit set the
    // TEE signed over. The off-chain TEE's `evening` check reads this log from
    // the withdrawal tx and asserts it matches the `notesHash`/`exitsHash` it
    // produced at `afternoon` time. For the claim path the same structure acts
    // as a forward-compatible hook for Phase 6 - once the L2 contract verifies
    // the TEE signature on-chain, the digest preimage will include these
    // commitments, so emitting them now means no post-hoc reshuffling.
    #[event]
    struct OxideBinding {
        notes_hash: Field,
        exits_hash: Field,
    }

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
    // `notes_hash` / `exits_hash` are the caller's commitment to the approved
    // note set and exit set, emitted publicly via `_yeet` so off-chain
    // observers (TEE evening, Phase 6 on-chain verifier) can bind the tx to
    // the attestation. Nothing is verified on-chain yet - that's Phase 6.
    //
    // TEE_SEAM: Phase 6 will add a `tee_sig` argument and check it between
    // `consume_l1_to_l2_message` and the balance increase, against a digest
    // that includes `(notes_hash, exits_hash)`. Keep the straight-line body
    // below intact so that wiring is additive.
    #[external("private")]
    fn claim(
        recipient: AztecAddress,
        amount: u128,
        shared_secret: Field,
        message_leaf_index: Field,
        notes_hash: Field,
        exits_hash: Field,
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

        self.enqueue_self._yeet(notes_hash, exits_hash);
    }

    // Debits `amount` from `from`'s private balance and emits an L2 -> L1 message the
    // Phase 4 Portal will consume. The caller's PXE must own enough notes under `from`
    // to cover `amount` - BalanceSet::sub will fail to find spendable notes otherwise.
    //
    // `notes_hash` / `exits_hash` are the caller's commitment to the approved
    // note set (change note, if any) and the exit message the TEE's `afternoon`
    // call signed over. They're emitted publicly via `_yeet` so the TEE's
    // `evening` check can bind this tx to its initiation attestation.
    //
    // TEE_SEAM: Phase 6 will add a `tee_sig` argument and check it between
    // `sub` and `message_portal`, against a digest that includes
    // `(notes_hash, exits_hash)`. Keep the body below intact so wiring is
    // additive.
    #[external("private")]
    fn withdraw(
        from: AztecAddress,
        l1_recipient: EthAddress,
        amount: u128,
        notes_hash: Field,
        exits_hash: Field,
    ) {
        let config = self.storage.config.read();

        self.storage.balances.at(from).sub(amount).deliver(MessageDelivery.ONCHAIN_CONSTRAINED);

        let content_hash = get_withdraw_content_hash(l1_recipient, amount);
        self.context.message_portal(config.portal, content_hash);

        self.enqueue_self._yeet(notes_hash, exits_hash);
    }

    #[external("utility")]
    unconstrained fn balance_of_private(owner: AztecAddress) -> u128 {
        self.storage.balances.at(owner).balance_of()
    }

    // Public tail that emits the OxideBinding commitment. `claim` and
    // `withdraw` enqueue this from their private body so the binding lands in
    // the tx's public logs and is addressable by off-chain consumers. The
    // `only_self` guard keeps external callers from emitting arbitrary
    // bindings and impersonating a real claim / withdraw.
    #[external("public")]
    #[only_self]
    fn _yeet(notes_hash: Field, exits_hash: Field) {
        self.emit(OxideBinding { notes_hash, exits_hash });
    }

    // TEE_SEAM: Phase 6 extension points. Search this file for `TEE_SEAM`.
    //
    // 1. `claim` signature gains a trailing `tee_sig: [Field; N]` param.
    // 2. Between `consume_l1_to_l2_message` and the balance `add`, insert a
    //    signature check over a digest that includes
    //    `(recipient, amount, notes_hash, exits_hash)`, using the registry
    //    key baked into `Config` by the Phase 6 initializer.
    // 3. Same two extensions for `withdraw`, between `sub` and
    //    `message_portal`.
    //
    // The straight-line bodies above (and the `_yeet` tail) are intentionally
    // minimal so Phase 6 wiring is additive, not a rewrite. Do not move the
    // `consume_l1_to_l2_message -> balances.add` / `sub -> message_portal`
    // orderings.
}
