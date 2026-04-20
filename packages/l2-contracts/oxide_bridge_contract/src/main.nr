pub mod config;
pub mod content_hash;

use aztec::macros::aztec;

#[aztec]
pub contract OxideBridge {
    use crate::config::Config;
    use crate::content_hash::{
        compute_stealth_recipient_hash, CONSTANT_SECRET, get_claim_content_hash,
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
    // produced at `afternoon` time. The claim path emits the same struct so
    // off-chain provenance (note-wellformedness chaining, Alvaro) can stitch
    // a claim tx back to the breakfast attestation that blessed it. The TEE
    // signature itself is *not* part of this event - the bridge never handles
    // it on-chain; sig plumbing lives outside the contract.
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
    fn constructor(admin: AztecAddress, portal: EthAddress) {
        self.storage.config.initialize(Config { admin, portal });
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
    // observers (TEE evening, note-wellformedness chaining) can bind the tx
    // to the attestation. The contract never verifies this binding on-chain.
    //
    // Out of scope (deferred to off-chain note-wellformedness work, tracked
    // with Alvaro): emission of the TEE signature itself, and any verification
    // of the attestation chain that produced `notes_hash` / `exits_hash`. L2
    // will not do in-circuit signature checks in any phase - enforcement
    // lives on L1 (`Portal.withdraw`) and in off-chain provenance.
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
            self.context.chain_id(),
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
    // Same scope rule as `claim`: no in-circuit signature verification in any
    // phase. Sig emission for off-chain provenance chains is deferred to the
    // note-wellformedness work (Alvaro); L1 `Portal.withdraw` is the sole
    // signature-gated release point.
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

    // Scope note: the L2 contract never verifies the TEE signature in-circuit,
    // and `_yeet` never carries it. Sig-based provenance (binding a claim / a
    // spent note back to a specific TEE attestation) is picked up off-chain by
    // the note-wellformedness work (Alvaro). L1 `Portal.withdraw` is the sole
    // signature-gated release point; everything here is a straight-line body
    // plus a public `OxideBinding` tag so off-chain consumers can thread the
    // chain together.
}
