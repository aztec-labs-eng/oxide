# How it works

Oxide has three user operations: deposit, transfer and withdraw. When Aztec moves to a new rollup, the portal can freeze, and users then get their tokens back with a refund. [Escrow and custody](./escrow) shows where the tokens are at each step. The full specification is the [design document](https://github.com/aztec-labs-eng/oxide/blob/main/engineering-design-docs/oxide.md).

## The core idea

For each operation the enclave checks two things:

- Each note that the operation spends has a valid signature from a registered enclave. Each deposit that it spends is a real L1 to L2 message.
- The amounts of the new notes and withdrawals equal the amounts of the spent notes and deposits.

The enclave is stateless. It does not read L1 or L2, so it cannot confirm that a note it signs will exist. It signs *validity conditions* instead. Each later enclave checks them again. At the end, the L1 portal also checks them:

| Condition | Meaning |
| --- | --- |
| `anchorBlockHash` | The note can be spent only if this L2 block is an ancestor of the current chain. |
| `requiredNullifiers` | The note can be spent only if the transaction that created it emitted all these nullifiers. This stops double spends across transactions. |
| `teeNotes` | The creating transaction must bind itself to this set of notes. This stops double spends in one transaction. |
| `withdrawalMessageHashes` | The creating transaction must bind itself to this set of withdrawals, and each one must be an L2 to L1 message of that transaction. |

The transaction publishes these conditions as public logs. When a user spends the note later, the next enclave checks that the creating transaction met them. It also checks that a registered enclave signed the note: the signer's `TeeRegistry` registration message must be in the L1 to L2 message tree. The signatures chain from block to block until a withdrawal reaches an archive root that the rollup has proven on L1.

A wallet runs the same checks when it syncs incoming notes. It counts a note only when the note passes them.

Each signature also names its portal link: the L1 portal, the L2 token and the `TeeRegistry`. A signature for one portal does not verify on another.

## Deposit

<OxSequence
  :actors="[
    { id: 'u', label: 'User', tone: 'actor' },
    { id: 'p', label: 'OxidePortal', tag: 'Ethereum', tone: 'contract' },
    { id: 'a', label: 'OxideToken', tag: 'Aztec', tone: 'aztec' },
    { id: 'e', label: 'Enclave', tag: 'AWS Nitro', tone: 'enclave' },
  ]"
  :steps="[
    { from: 'u', to: 'p', label: 'deposit(recipientCommitment, amount)' },
    { from: 'p', to: 'a', label: 'L1 to L2 message' },
    { note: 'The recipient\'s wallet runs store_deposit' },
    { from: 'u', to: 'e', label: 'spend: message inclusion proof' },
    { from: 'e', to: 'u', label: 'signatures for new notes', reply: true },
    { from: 'u', to: 'a', label: 'tx: consume message, create notes' },
  ]"
/>

1. The depositor computes `recipientCommitment` off-chain from the Aztec `recipient` and a high-entropy `sharedSecretSalt`. The depositor and the recipient both know the salt. The commitment hides the recipient on L1.
2. The depositor approves the portal and calls `deposit(recipientCommitment, amount)`. The portal pulls the tokens and sends an L1 to L2 message to Aztec's inbox.
3. When the message is in L2 state, the recipient's wallet records the deposit with `store_deposit`. This is a local simulation. It sends no transaction. The deposit then counts in the balance.
4. The next transfer or withdrawal spends the deposit. The enclave checks the inclusion proof of the message and adds the deposit's nullifier to `requiredNullifiers`, so a deposit can be spent only once.

The application decides how the depositor and the recipient share the salt. zk.money uses stealth deposit addresses. See [Relayers](/relayer/#deposits).

## Transfer

1. The wallet simulates the transfer. The token reports the notes that it spends and creates.
2. The wallet collects the data that the enclave needs from an Aztec node: the effects of the transaction that created each spent note, membership proofs to a recent `anchorBlockHash`, and the membership proof of each signer's registration message.
3. The wallet seals the request to an enclave. The enclave checks each spent note and that the amounts balance. Then it signs each new note.
4. The wallet runs the same calls again with the signatures attached. The last call publishes the validity conditions.

Note randomness comes from a seed and a counter, so the real transaction creates the notes that the enclave signed. Each transfer and each withdrawal also creates a change note for the sender, even when the change is 0. Because of this, the note count does not show an exact spend.

## Withdraw

A withdrawal has two steps, because L1 trusts only proven L2 state.

1. Initiation on L2: the user spends notes as in a transfer. The token sends an L2 to L1 message for `(executor, userPayloadHash, amount, proverTip, randomness)`, and the enclave signs it.
2. Finalization on L1: when a proven checkpoint covers the initiation, an enclave checks the initiation transaction. It co-signs the withdrawal against the archive root of that checkpoint. Anyone can then call `withdraw` on the portal.

The portal checks four things before it pays:

1. The L2 to L1 message is in the rollup's outbox.
2. The co-signature recovers to an enclave that the portal's `TeeRegistry` registered.
3. The archive root comes from a proven checkpoint that the caller names.
4. Nobody used the `withdrawalId` before.

The portal then sends `amount - proverTip` to the executor and calls it with the user payload and a relayer payload. The executor pays the recipient. The portal keeps `proverTip` for the prover whose proof first made the message consumable.

The message commits to the hash of the user payload, and the executor reads the recipient and any relayer tip from that payload. Because of this, the caller of `withdraw` cannot change them. The caller chooses only the relayer payload, for example the address that gets its tip. See [Write an executor](/contracts/l1#receive-a-withdrawal-write-an-executor).

## Freeze and refunds

Anyone can freeze a portal when Aztec's registry names a different canonical rollup. A freeze is permanent. The portal has no owner, so nobody can freeze it for another reason.

The freeze records the last proven checkpoint and closes deposits. Withdrawals up to that checkpoint still finalize with `withdraw`. Three refund flows return all other tokens, each with a proof against the frozen archive. See [Freeze and recovery](/portal/freeze).
