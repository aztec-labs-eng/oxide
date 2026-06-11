# Lazy claiming PendingDeposit note approach

The StealthDepositNote is the note that will be created in the announcement tx sent by the resolver and it defines a StealthDeposit contract that can be re-used and can be used with multiple asset.
Its content form constructor args of StealthDeposit contract and hence can be used to recreate its address:


```rust
struct StealthDepositNote {
    recovery_address: EthAddress,
    rollup_version: u32,
    deposit_pool: EthAddress,
    subsidy_manager: EthAddress,
    message_secret: Field,
    // recipient_hash: Field, - not needed as the auto-injected note owner is the recipient and we explicitly send shared_secret/message_secret
}
```

Then on the zk.money side for a given l2 token:
1. Fetch all the reminder notes and compute the `stealth_address`es,
2. fetch all the `Sweep` events on the `StealthDeposit` contracts

TODO: Add this event

```diff
+ event Sweep(uint256 index, uint256 amount);
```

with this info and the reminder note we can recreate the message hash.


3. then for each found deposit call:

```rust
contract Token {
    #[utility]
    fn store_unclaimed_deposit(
        inbox_index: u32,
        amount: u128,
        recipient: AztecAddress, // owner of the StealthDepositNote
        note: StealthDepositNote,
    ) {
        // Recompute the message nullifier exactly as `claim` -> `consume_l1_to_l2_message` will emit it,
        // and revert if the message was already consumed.
        let content_hash = get_claim_content_hash(note.message_secret, recipient, amount);
        let message_hash = compute_l1_to_l2_message_hash(
            self.storage.portal_address.read(), // L1 sender, same as `claim` passes to `consume_l1_to_l2_message`
            self.context.chain_id(),
            self.context.this_address(),
            self.context.version(),
            content_hash,
            compute_secret_hash(CONSTANT_SECRET),
            inbox_index as Field,
        );
        let inner_nullifier = compute_l1_to_l2_message_nullifier(message_hash, CONSTANT_SECRET);
        // `check_nullifier_exists` (aztec::oracle::nullifiers) silos the inner nullifier with the current
        // contract address — the same siloing the kernel applies to the nullifier `claim` emits.
        assert(!check_nullifier_exists(inner_nullifier), "deposit already claimed");

        // Persistent storage
        CapsuleArray::at(UNCLAIMED_DEPOSITS_SLOT).push(UnclaimedDeposit {
            inbox_index,
            amount,
            note,
        });
    }
}
```

4. then `balance_of` returns a sum of both actual notes and the unclaimed deposits.
5. `transfer_private_to_private` preferentially spends real notes and if the balance is not enough starts claiming deposits.


Note that in step 3. we don't verify the message is real as we want to delay fetching of sibling paths to improve privacy.
I think this is an ok tradeoff (especially when in the future we will hopefully streamline this for devs with the proposal at the end of this document.)
