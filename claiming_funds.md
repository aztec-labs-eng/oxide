# Lazy claiming PendingDeposit note approach

- refactor this such that there is no amount in the pending deposit
- return balance of only after the message can actually be claimed, until then it doesn't exist
- have stealth address preimage in the Deposit note
- refactor transfer to actually spend the funds (kernel is 100k and inclusion proof is cheap)

The Deposit note is the note that will be created in the announcement tx sent by the resolver.
It will look as follows:

```rust
struct Deposit {
    stealth_deposit_address: EthAddress,
    amount: u128,
}
```

Then on the zk.money side:
1. `balance_of_including_pending` utility call returns sum of `PendingDeposit` notes and standard notes - this results in the user seeing the balance in the UI immediately,
2. when a user initiates transfer, zk.money queries `guarantee_transfer_amount_available(amount: u128) -> BoundedVec<Field, MAX_DEPOSITS_PER_PAGE>` that returns smallest amount of stealth addresses whose deposits need to be claimed. If there is enough of claimed balance nothing is returned.
3. zk.money obtains the actual l1l2 messages based on the stealth addresses from events on-chain and does creates a `BatchCall` with call to `claim` for each of these deposits. The notes created by claim will get squashed in the same tx because we need them for the `amount`.


Note 1: We preferentially spend claimed funds as delaying spending of the pending funds is good for privacy
Note 2: Point 1 assumes that the relayers will be fast enough for the balance to be spendable fast enough - if they don't relay fast enough then the displayed balance might not be spendable. I would initially not handle this explicitly in the UI and I would focus on making sure relayers are fast.
Note 3: I decided to use `BatchCall` instead of having `transfer_private_to_private` handle the claiming because I don't think it really makes sense for `transfer_private_to_private` to handle it because:
1. it makes the function more expensive and complicated,
2. the flow is already non-standard so I don't think there is much value in cutifying the API,
3. In the next section is a proposal how I imagine we should refactor messaging such that no extra work would be needed by zk.money.


# Rough sketch of my messaging refactor proposal
I think we designed messages incorrectly and we should make them more similar to notes and standardize them.
I am thinking this because we are forcing zk.money to implement non-standard infra for what is a very standard flow.

There is no reason for a a recipient to not be included in the message and then the message being spendable via `nhk` like notes:

```rust
struct HiddenRecipient {
    randomness: Field,
    l2_recipient: AztecAddress,
}
```

```rust
struct L1L2Message {
    hidden_recipient_hash: Field,
    amount: u128, // This would depend on the app (it could also be e.g. NFT id)
}
```

Then in the Inbox contract we would use our unconstrained tagging mechanism and we would emit a log for the `l2_recipient`.

Archiver would be loading these logs and AztecNode would be returning it via `getPrivateLogsByTags`.
The message in the log would be of new type: `PRIVATE_L1L2_MSG_TYPE_ID: u64 = 3`

This would be equivalent to `UNCONSTRAINED_ONCHAIN`.
`CONSTRAINED_ONCHAIN` would be possible if the contract dev deployed a custom noir circuit verifier on L1 that would verify encryption etc.
If we don't emit the log then we have `OFFCHAIN` delivery.