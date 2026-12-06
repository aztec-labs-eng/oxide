# How it works

Oxide has three user operations (deposit, transfer, withdraw) and one emergency mode (freeze, then refund). This page explains each at the level you need to build on Oxide. Where the escrowed tokens sit and what can move them is covered in [Escrow and custody](./escrow). The full specification lives in the [design document](https://github.com/aztec-labs-eng/oxide/blob/main/engineering-design-docs/oxide.md).

## The core idea

For every operation the enclave checks two things:

- **Inputs are valid.** Each note being spent carries a valid signature from a registered enclave, and each deposit being claimed is a real L1 to L2 message.
- **Value is conserved.** The amounts of the notes and withdrawals being created equal the amounts of the notes and deposits being consumed.

The enclave is stateless. It never reads L1 or L2 itself, so it can't confirm on its own that a note it is asked to sign will actually be created. Instead it signs *validity conditions* that every later enclave, and finally the L1 portal, re-checks:

| Condition | Meaning |
| --- | --- |
| `anchorBlockHash` | The note is only spendable if this L2 block is an ancestor of the current chain. |
| `requiredNullifiers` | The note is only spendable if the transaction that created it emitted all of these nullifiers. Prevents double spends across transactions. |
| `teeNotes` | The creating transaction must bind itself to exactly this set of notes. Prevents double spends within a transaction. |
| `withdrawalMessageHashes` | The creating transaction must bind itself to exactly this set of withdrawals. |

The transaction publishes these conditions as public data alongside its effects. When someone later spends the note, the next enclave checks that the creating transaction really did meet them, and that the earlier signer was registered in Aztec's public state at that point. Signatures chain from block to block until a withdrawal lands on an archive root that the rollup has proven on L1.

Recipients run the same checks when they sync incoming notes, so a wallet knows a note is spendable before it relies on it.

## Deposit

<OxSequence
  :actors="[
    { id: 'u', label: 'Depositor', tone: 'actor' },
    { id: 'p', label: 'OxidePortal', tag: 'Ethereum', tone: 'contract' },
    { id: 'a', label: 'OxideToken', tag: 'Aztec', tone: 'aztec' },
    { id: 'e', label: 'Enclave', tag: 'AWS Nitro', tone: 'enclave' },
  ]"
  :steps="[
    { from: 'u', to: 'p', label: 'deposit(recipientHash, amount)' },
    { from: 'p', to: 'a', label: 'L1 to L2 message' },
    { note: 'Later, once the message is in L2 state' },
    { from: 'u', to: 'e', label: 'claim: secret + inclusion proof' },
    { from: 'e', to: 'u', label: 'signatures for new notes', reply: true },
    { from: 'u', to: 'a', label: 'tx: consume message, create notes' },
  ]"
/>

1. The depositor computes `recipientHash = sha256(DOMAIN || messageSecret || recipient)` off-chain. `messageSecret` is a high-entropy salt shared by depositor and recipient, so the L2 recipient stays hidden on L1.
2. The depositor approves the portal and calls `deposit(recipientHash, amount)`. The portal pulls the tokens into escrow and posts an L1 to L2 message to Aztec's inbox.
3. Once the message is in L2 state, the recipient claims it. Claims are lazy: the SDK records an unclaimed deposit, and the token consumes it in a later transfer or withdrawal whose amount the recipient's notes don't cover.

## Transfer

1. The wallet **simulates** the transfer. The token contract reports which notes it would spend and create.
2. The wallet collects the proofs the enclave needs from an Aztec node: the effects of each spent note's creating transaction, membership proofs back to a recent `anchorBlockHash`, and the signer's registration in the public data tree.
3. The wallet sends the request to an enclave over an encrypted channel. The enclave checks every spent note, checks that amounts balance and that each created note is within the per-transaction cap, and signs every new note.
4. The wallet re-runs the same calls with the signatures attached and publishes the validity conditions at the end of the transaction.

Note randomness comes from a seed and a counter, so the real transaction creates exactly the notes the enclave signed during simulation.

## Withdraw

Withdrawals take two steps because L1 only trusts proven L2 state.

1. **On L2**, the user burns notes like a transfer and emits an L2 to L1 message for `(l1Recipient, amount, processorTip, proverTip, randomness)`. The enclave signs it.
2. **On L1**, once the epoch with the burn is proven, an enclave checks the burn transaction and produces a co-signature bound to a proven archive root. Anyone can then call `withdraw` on the portal.

The portal checks four things before paying out:

1. The L2 to L1 message is in the rollup's outbox.
2. The co-signature recovers to a registered enclave.
3. The archive root the enclave signed has been proven.
4. The `withdrawalId` has not been used before.

The recipient receives `amount - processorTip - proverTip`. The tips pay whoever submitted the L1 transaction and the prover whose proof made the message consumable. A user who doesn't want to send an L1 transaction sets a tip and lets a relayer finish the withdrawal through the Reward Pool.

## Freeze and refunds

A portal can be frozen once, for good:

- by anyone, once Aztec's registry points at a new canonical rollup, or
- by the owner in an emergency, if ownership hasn't been renounced.

Freezing snapshots the last proven checkpoint and closes deposits. From then on users recover tokens directly on L1, using proofs against the frozen archive. See [Freeze and recovery](/portal/freeze) for the four refund paths.
