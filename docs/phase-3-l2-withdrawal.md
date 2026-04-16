# Phase 3 - L2 withdrawal

## Status

Done. `OxideBridge.withdraw(from, l1_recipient, amount)` lives in `packages/l2-contracts/oxide_bridge_contract/src/main.nr` - it debits `from`'s private `BalanceSet` and calls `context.message_portal` with the content hash from `get_withdraw_content_hash`. The e2e test in `packages/l2-contracts/test/e2e/claim.test.ts` chains deposit -> claim -> replay-guard -> withdraw and cross-checks the emitted L2 -> L1 message hash against `computeL2ToL1MessageHash` on the TS side. `TEE_SEAM:` comments mark the Phase 5 extension points.

Build the smallest working L2 withdrawal flow that debits the L2 position and emits the L2 -> L1 message.

Mostly based on:
- https://github.com/obsidionlabs/obsidion-wallet/blob/Ch/l1tol2/packages/aztec-contracts/contracts/token_bridge/src/main.nr
- https://github.com/obsidionlabs/obsidion-wallet/blob/Ch/l1tol2/packages/aztec-contracts/contracts/obsidion_token/src/main.nr

## Scope

- debit the L2 side
- emit the withdrawal message
- preserve compatibility with the later TEE/binding model

## Deliverable

- one working L2 withdrawal initiation path
- still operating in the sound-world model

## Reference - L2 withdrawal sketch

```rust
    #[event]
    struct Withdrawn {
        tee_sig: Signature,
    }

    #[external("private")]
    fn withdraw(
        from: AztecAddress,
        l1_recipient: EthAddress,
        amount: u128,
        notes_hash: Fr,
        exits_hash: Fr
    ) {
        let config = self.storage.config.read();
        assert(amount <= 2500 * config.precision, "violated tx limit");

        let content = get_withdraw_content_hash(l1_recipient, amount);
        self.context.message_portal(config.portal, content);

        self.storage.private_balances.at(from).sub(amount).deliver(
            MessageDelivery.ONCHAIN_CONSTRAINED
        );

        self.emit(Withdrawn { tee_sig }).deliver_to(
            from,
            MessageDelivery.ONCHAIN_UNCONSTRAINED,
        );

        self.enqueue_self._yeet(notes_hash, exits_hash);
    }
```
