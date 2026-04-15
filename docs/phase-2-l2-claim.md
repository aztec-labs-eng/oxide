# Phase 2 - L2 deposit claim

## Status

Done. The minimal claim path lives in `packages/l2-contracts/oxide_bridge_contract/src/main.nr::claim` and is exercised end-to-end (happy path + replay guard) by `packages/l2-contracts/test/e2e/claim.test.ts`. The Noir parity test `oxide_bridge_test/src/lib.nr::constant_secret_matches_portal` pins the shared L1/L2 `CONSTANT_SECRET` constant. Phase 5 extension points are marked with `TEE_SEAM:` comments in `main.nr` so the TEE wiring can be added without reshuffling the existing body.

Build the smallest working L2 claim flow that consumes the L1 -> L2 message and credits the deposit into the L2 setup.

Mostly based on:
- https://github.com/obsidionlabs/obsidion-wallet/blob/Ch/l1tol2/packages/aztec-contracts/contracts/token_bridge/src/main.nr
- https://github.com/obsidionlabs/obsidion-wallet/blob/Ch/l1tol2/packages/aztec-contracts/contracts/obsidion_token/src/main.nr

## Scope

- consume the message
- create or credit the claimed position
- keep the shape compatible with the later oxide binding flow

## Deliverable

- one working L1 deposit -> L2 claim path
- no real TEE inputs required yet

## Reference - L2 claim sketch

```rust
    #[event]
    struct OxideBinding {
        notes_hash: Fr,
        exits_hash: Fr,
    }

    #[event]
    struct Claimed {
        tee_sig: Signature,
    }

    #[external("private")]
    fn claim(
        recipient: AztecAddress,
        amount: u128,
        shared_secret: Field,
        stealth_tag: Field,
        message_leaf_index: Field,
        tee_sig: Signature,
        notes_hash: Fr,
        exits_hash: Fr
    ) {
        let config = self.storage.config.read();

        // Verify claimer knows the shared secret that produced this stealth_tag
        let expected_tag = compute_stealth_tag(shared_secret, recipient);
        assert(expected_tag == stealth_tag, "invalid stealth proof");

        let recipient_hash = compute_stealth_recipient_hash(
            config.portal,
            expected_tag, // H(secret, recipient)
            config.l1_chain_id,
        );

        let content_hash = get_claim_content_hash(recipient_hash, amount);

        self.context.consume_l1_to_l2_message(
            content_hash,
            CONSTANT_SECRET,
            config.portal,
            message_leaf_index,
        );

        self.internal._increase_private_balance(recipient, amount);

        self.emit(Claimed { tee_sig }).deliver_to(
            recipient,
            MessageDelivery.ONCHAIN_UNCONSTRAINED,
        );

        self.enqueue_self._yeet(notes_hash, exits_hash);
    }

    #[external("public")]
    #[only_self]
    fn _yeet(notes_hash: Fr, exits_hash: Fr) {
        self.emit(OxideBinding { notes_hash, exits_hash });
    }
```
