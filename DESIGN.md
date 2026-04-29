## **Problem**

Aztec’s ZK circuits may contain soundness bugs during alpha. A single exploit could let someone fabricate invalid state transitions: inflating balances, creating value from nothing, or double-spending. Since the L1 bridge pools all depositor funds, one exploit drains everyone.

Oxide adds an independent verification layer: a TEE (trusted execution environment) that co-signs token transactions after independently checking it is valid. The TEE and the ZK circuits are different codebases, different trust assumptions, and different attack surfaces. An attacker must compromise both simultaneously to steal funds.

## **Assumptions**

In this design, when we talk about “compromising Aztec” we imply compromising only the private part. We’ll assume that everything performed on the sequencer side executes correctly, including

- AVM execution
- TX effects generation from TX objects
- Insertion in the trees and tree operation rules
- Block/Checkpoint/Epoch building

Since all the above are enforced by the committee / L1 contract.

However, for the private part of Aztec, we assume the attacker has complete control and can generate whatever tail public inputs they like, meaning the TX object can contain anything.

Since the public section is not compromised, the derivation from TX object to TX effects must be preserved, as well as the evolution of the tree states, as well as any public calls that do appear in the tx object.

The pieces of L2 state that we consider safe are:

- The L1L2Msg tree: only writable from L1
- The public data tree: only writable from public functions
- The archive tree, including the tx effects stored in the block header leaves
- The nullifier tree, partially. Anybody can write there any value they want, but the rules of the tree are enforced by the comittee, so no duplicate nullifiers can appear in tx effects.

## Known limitations

- The TEE validates a specific custom token contract logic only
- The token is purely private: no interactions with public state other than L1 deposits/withdrawals
- Authorization of transfers on the TEE side comes from knowledge of the NSK. If the L2 is compromised, traditional account abstracted authorization no longer applies. Any balance owned by escrow contracts / key-compromised users relying entirely on account abstraction to authorize note transfers is immediately compromised.

## **Actors**

| Actor              | Description                                                                                                                                                                                |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **User**           | Holds private notes on L2. Initiates deposits, transfers, and withdrawals.                                                                                                                 |
| **Enclave**        | An AWS nitro enclave TEE that verifies transactions and signs assertions. Stateless, processes one request at a time and retains nothing, other than the signing keys. Anyone can run one. |
| **L1 Bridge**      | Smart contract on Ethereum that holds deposited funds and processes withdrawals, and holds a registry of approved enclaves.                                                                |
| **Asserted Token** | L2 token contract. Integrated bridging logic for simplicity.                                                                                                                               |

## Core idea

The enclave checks conservation of value in token operations and prevents double spends. In order to do that, it:

- Validates spent notes and deposits
- Validates newly created notes against spends

The enclave is truly stateless. It doesn’t communicate with the exterior, other than to receive user requests and answer them. It does not read state from L1 or L2. Due to those limitations, the enclave can’t verify the validity by itself of spent notes or created notes. What it does, instead, is to include in the signature *validity conditions* that downstream enclaves or, in the end, the L1 portal, need to verify.

The validity conditions the enclave signatures contain are:

- `anchorBlockHash`: The output we’re signing over is only spendable if this anchor block hash is an ancestor to the current chain
- `requiredNullifiers`: The output we’re signing over is only spendable if it was created in a tx that included all these requiredNullifiers. Used for avoiding double spends cross-tx.
- `teeNotes`: The output we’re signing over is only spendable if it was created in a tx that bound itself to this set of notes. Used for avoiding double spends within one tx.
- `teeExits`: The output we’re signing over is only spendable if it was created in a tx that bound itself to this set of exits. Used for avoiding double spends within one tx.

The enclave uses `anchorBlockHash` to read data. For example, in order to validate the signature of previous enclaves over the notes being spent, it needs to be able to check that the public keys are in one of the parts of L2 state considered safe, like the public data tree (provided it’s written by a public function with no trust on the private side).

As a simple example, consider a token transfer, where you are spending one note A and creating a note B. The enclave you contact will produce a signature that validates that note B is valid if a given `anchorBlockHash` is on the current chain, and if the nullifier for note A is emitted, as well as your tx being bound to the new note B only. 

The enclave will produce that signature to note B, based on some validations on note A:

- It was produced in a TX ancestor to `anchorBlockHash`
- The requester presented a signature from another approved enclave (checked in the public data tree at `anchorBlockHash` )
- The TX that produced it fulfilled all requisites about `anchorBlockHash` (via membership proof) `requiredNullifiers` , `teeNotes` and `teeExits` (by looking at tx effects)

Note here that there are two `anchorBlockHash` at play. The one that note A was signed over, and the one note B will be signed over. The enclave checks that A’s `anchorBlockHash` is an ancestor to B’s `anchorBlockHash` , chaining the events.

With that setup, we check on spend that the note A, being spent, was created following the same value conservation rules, and we sign over the rules to spend the new note B that will be created. 

Upon receiving notes, users need to check that they were created following the rules (`requiredNullifiers`, etc), to be sure that they will be able to contact later an enclave to spend them. The note sync code needs to validate the same things that the enclave will validate on spend. 

### The big caveat

Since all these validations occur “after the fact”, **this token is not composable autonomously**. You can’t, for example, create a contract that gives you a different token in exchange for asserted token, since you can be sending notes that don’t carry the appropriate signatures, or that don’t follow the rules. Functionally, notes of the AssertedToken are considered to have “unconstrained note delivery”.

## Setup

### L1

The TeePortal contract needs some initialization parameters:

- An external contract that validates kyc checks on deposits
- Some deposit caps (tx limit, global limit, and the global limit rate)
- It should be bound to a specific rollup version
- It should receive the l2 token address

We have not specified here the logic for allowing enclaves to be registered on L1, since that’s considered the “periphery” of the protocol. A separate contract will decide the conditions to allow registering the enclave public keys or not. We expect this to be some kind of noir proof that checks the AWS issued attestation, but it could include extra mechanisms like a time delay before being added to the set, with multisig deny / fast track, etc.

### L2

The AssertedToken contract must perform some operations on construction:

- It should receive the L1 portal address on construction parameters
- It should set its own upgradeability delay to ~Infinity. A compromised kernel could forge msg.sender on public calls, and upgrade other contracts without their consent. By setting the upgradeability delay to ~Infinity, we prevent that.

When registering an enclave on L1, a L1L2Msg should be sent, so enclaves can check from the L2 state that the public key of the new enclave was registered on L1. We might need to consume the message on a public function and put it in the public data tree for easier access.

### Enclave

The PCR0 (basically a code hash) of the enclave code needs to bind to (hardcoding the values):

- L1 Portal address
- L2 Token address
- L1 chain id
- L2 version

The process for anybody to be able to deploy their own aws nitro enclaves is not defined in this spec, since it’s tightly related to the registration process, which is considered out of scope of this document. The scope of this document regarding the enclave is “what should the enclave code do”.

## Deposit

<aside>
❓

If we disregard what the Obsidion guys made already, we could just use actual stealth addresses as the `recipient` BUT require a signature from that recipient as part of the claim. Allowing them to specify where the funds should go, e.g., sign the `nullifier` and the `actual_recipient`.

</aside>

To deposit, a user will first derive a `recipient_hash` which commits to the `recipient` in a manner that is hiding to people seeing it on L1. The `secret` here may be derived using fancy tricks from stealth addresses and ENS. 

$$
\mathcal{H}(\texttt{DOMAIN} || \texttt{chainId} || \texttt{portal} || \mathcal{H}(\texttt{secret} || \texttt{recipient}))
$$

The `recipient_hash` and `amount` deposited is added as a cross-chain message to the inbox. The `amount` is restricted based on a GLOBAL and a TX limit at the L1 level.

Furthermore, the transaction will only be accepted at the L1 smart contract, if the depositor (`msg.sender`) passes some compliance check, expected to be [Predicate](https://predicate.io/), akin to what we had on the token sale. 

When the user needs to claim the deposit, they will request a signature from the TEE. The user provides:

- An anchor block hash, where the L1L2 message is present
- The `secret`
- The `recipient`
- The `amount`
- A membership proof for the L1L2 message into the L1L2Message tree root of the anchor block hash

The TEE can then compute the `content_hash` using the `secret` , `recipient` and `amount` and then validate the inclusion using the merkle proof.

The TEE derives the `nullifier` for the L1 → L2 message, and adds it to the `requiredNullifiers` set, preventing double spends of the deposit. It also adds the amount of the deposit to an `amountBridged` variable, that will be compared with the amount in new notes created in the transaction.

The TEE allows the user to create notes to use the bridged amount. The notes will be signed relative to this `anchorBlockHash` and `requiredNullifiers`. See the next (Transfer) section for more details.

## Transfer

The user wishes to transfer some notes. In order to do that, it needs to spend previously produced and signed notes, and produce new ones. The user performs the simulation of the operation, where the contract will report offchain effects detailing which notes were nullified and which notes where created.

With the knowledge of what will happen in the transfer, the user chooses an `anchorBlockHash` and contacts an L2 node to collect the data the enclave will need for validating the operation. The per note data to collect in order spend will be:

- All the effects of the tx hash where he received the note
- A membership proof of those effects → sponge blob hash → block header → archive root → `anchorBlockHash` (we’ll call this a tx effects ancestor proof)
- The preimage of his account address
- His NSK
- The note preimage including the signature
- A membership proof of the spent note signature `anchorBlockHash` → current `anchorBlockHash`
- A membership proof `noteSignerPublicKey` → `publicDataTreeRoot` → current `anchorBlockHash`

With that information, the enclave can validate the spend, by checking:

- That the owner address matches the address preimage passed in
- That the nsk is the nsk of the address preimage passed in
- Validate the tx effects ancestor proof, which means that they belong to a tx that happened in the past of `anchorBlockHash`
- That the effects where the transaction was produced follow the rules
    - The siloed note hash that was signed produces exactly one unique note hash in the effects following protocol rules of uniquefying
    - They contain exactly one log prefixed by a known selector for teeNotes where there is a set of siloed note hashes, and that the siloed note hash being spent is one of them
    - They contain exactly one log prefixed by a known selector for requiredNullifiers where all nullifiers in requiredNullifiers were emitted in the tx
    - They contain exactly one log prefixed by a known selector for teeMetadata where there is the public key of the signer, and the anchorBlockHash that the signature was performed with.
- That the `teeMetadata.anchorBlockHash`  of the note being spent is an ancestor of the current `anchorBlockHash`
- That the spend signature is valid
- And that the public key of the signer is one of the L1 validated signers (by looking inside the public data tree)

The enclave performs the following flow:

- Per spend, validate the spend following the rules above and
    - compute the nullifier for the note, and add it to a local set of `requiredNullifiers`
    - add the amount of the spend to a variable `amountSpent`
- Per new note created, compute `amountCreated` and its `siloedNoteHash`
    - Fail if `amountCreated` ≠ `amountSpent`
- Compute the siloed note hashes of the new notes
    - For simplicity, `teeNotes`  = `siloedNoteHashes` . If we wanted to use multiple token contracts with tee signatures in the same tx, we’d need to have `teeNotes` be the union of all notes created.
- Sign over each of the siloed note hashes:
    - `anchorBlockHash`
    - `tokenAddress`
    - `siloedNoteHash`
    - `requiredNullifiers`
    - `teeNotes`
- Return to the user `signatures` , `requiredNullifiers` , `teeNotes` , and the enclave own `publicKey`

Now the user has:

- For every created note, a signature by an enclave. We’ll embed this signature in the delivered note.
- Shared to all created notes, data availability components
    - `requiredNullifiers`
    - `teeNotes`
    - `teeMetadata` = `publicKey` , `anchorBlockHash`

The user puts capsules in for the signatures of the notes, so the contract can include them in the data to deliver the recipient. The user also creates a multicall and calls a separate function that will emit the data availability components unencrypted.

In order for this second simulation to produce the same siloed note hashes as the original one, our contract will use as a source of note randomness a randomness seed capsule hashed together with the side effect counter of the note. As long as we add operations at the **end** in our second simulation, the randomness should match.

The user simulates and sends the tx. The recipient, upon receiving the notes, will have custom sync code that will perform the same checks (except the address preimage one) as the enclave would do, to know that those notes are spendable and not bogus unsigned notes.

## Withdrawal

Withdrawals are a two-step process. In the first step, the enclave creates a signature similar to a transfer covering the burn and any change note. In the second step, after the transaction is included, the enclave produces an L1 co-signature that the bridge requires to release funds.

The co-signature will be based on a specific archive tree root. The L1 bridge will only validate the co-signature if the archive tree root is in a proven L2 checkpoint.

### **Step 1: L2 exit**

This L2 exit is similar to transfers, in fact, it can be unified with the transfer flow.

When requested to create a signature for a withdrawal, the enclave receives a set of input notes, optionally a change output note, and the withdrawal details (amount, destination).

For each input note, the enclave performs the **same verification as in Transfers**.

The enclave checks value conservation: `sum(input amounts) == change amount + exit amount`.

The enclave computes the expected L2-to-L1 message hash from the withdrawal parameters (amount, destination). This message hash is included in `teeExits`.

If there is a change note, the enclave computes its siloed note hash and includes it in `teeNotes`.

After the validation is complete, it produces one standard signature for the change note (like the ones from transfers), and one exit signature for the exit, which includes:

- `anchorBlockHash`
- `tokenAddress`
- `messageHash`
- `requiredNullifiers`
- `teeNotes`
- `teeExits`

The user submits on L2 this transaction in the same manner as in transfers, including `requiredNullifiers` , `teeNotes` and `teeExits`  da components.

### **Step 2: L1 co-signature**

After the transaction is included, the user needs to collect some data from the L2 node to be able to convince the enclave that the L2 operation was performed faithfully. In order to do that, chooses a recent `archiveRoot` and collects the following data:

- the tx effects of the l2 operation
- A ancestor tx effects proof relative to archive root
- The signature of the withdrawal
- For validating the signature of the withdrawal, a proof of `signature.anchorBlockHash` → `archiveRoot`
- A membership proof `exitSignerPublicKey` → `publicDataTreeRoot` → `archiveRoot`

With that, he can convince the enclave that the tx was executed faithfully, with the required nullifiers, binding itself to a valid set of `teeNotes` and `teeExits` , and that another registered enclave signed the operation, inside a given archive root.

Then, the enclave proceeds to sign over the withdrawal:

- The tx hash from which we are finalizing an exit
- The exit message hash we are finalizing
- The archive root it was checked on

The user can now send the signature to L1 

### **L1 bridge verification**

When processing a withdrawal, the L1 bridge performs three checks:

1. **Outbox check.** Verifies the L2-to-L1 message exists in the Aztec rollup’s outbox (standard Merkle proof). This is the rollup’s own guarantee that the message was produced on L2.
2. **Enclave co-signature.** Reconstructs the signature preimage, recovers the signer via `ecrecover`, and verifies it is a registered enclave. 
3. **Archive root:** Checks that the enclave signed over an archive root that has been proven.
    - This is inherently verifying the whole history of the funds that lead up to this withdrawal. Enclaves sign over bloch hashes, chaining with previous ones, finally leading up to the withdrawal cosignatures the final archive root is inherently checking that “all the previous steps actually happened on the L2”
4. **Replay protection.** Checks that the pair `[txHash, messageHash]` has not been consumed before, then marks it as consumed in EVM storage.
    - Without this, an attacker that was able to inject L2L1Msgs could spend them multiple times by reusing the same signature and spending duplicates on the outbox.

All must pass. The bridge then transfers the withdrawal amount to the destination address.

## Forced Rollup Migration

As part of the design, we need a migration path for when a new rollup replaces an old one.

The migration model is still explicit: users exit from the old rollup and deposit into the new one. The problem is that the old rollup might no longer be producing blocks. In that case users cannot rely on sending a new L2 transaction to withdraw in the usual way.

We decided not to solve this by keeping the old rollup alive with a committee. Instead, once the old rollup is no longer the one we want users to rely on, the L1 portal can be frozen and users can withdraw from L1 using data proven against the old rollup’s last proven state.

The important rule is:

Only proven data can be trusted to not be pruned.

So when the portal freezes, it snapshots the old rollup’s last proven checkpoint. It stores:

- the last proven checkpoint number
- the epoch containing that checkpoint
- the archive root at that checkpoint
- the outbox hash for that checkpoint

This frozen archive becomes the trust anchor for recovery.

After the portal is frozen, normal operation stops. In particular, the regular `withdraw` path is no longer accepted, because accepting both normal and recovery paths without a clear boundary can make the portal unbacked.

There are then two recovery paths.

### `withdrawPendingMessage`

This is for withdrawals that were already initiated on L2 before the freeze, but were not yet claimed on L1.

In this case the user already has an L2-to-L1 withdrawal message. The L1 portal should still consume that message through the normal outbox, because the outbox already gives us the right replay protection for that message occurrence.

The extra frozen logic is only needed to make sure we are not accepting messages that appeared after the freeze boundary.

For messages in epochs before the frozen epoch, the outbox consume is enough.

For messages in the frozen epoch, the caller must also prove the same message against the frozen epoch out hash. The check uses the same `leafIndex` for both paths. The sibling paths may differ because the live outbox state can continue changing after the freeze, but the path lengths must match. That gives us the same occurrence under the frozen boundary, while still letting `OUTBOX.consume` mark the message consumed in the usual way.

So the shape is roughly:

```solidity
require(epoch <= freezeEpoch);

if (epoch == freezeEpoch) {
  require(frozenPath.length == currentPath.length);
  MerkleVerify(messageHash, leafIndex, frozenPath, freezeEpochOutHash);
}

OUTBOX.consume(message, epoch, leafIndex, currentPath);
```

The TEE finalization signature is checked against the frozen archive root. This ensures the withdrawal operation itself was anchored in the proven frozen archive.

For epochs after the frozen epoch, we should simply revert.

### `withdrawFrozenNotes`

This is for users who never got to initiate an L2 withdrawal before the freeze.

In this path there is no existing outbox message. Instead, the user proves directly that they own spendable notes in the frozen archive.

The Noir proof takes fixed public inputs:

```
archiveRoot
amount
recipient
nullifier_0
...
nullifier_n
```

The number of nullifier slots is fixed. The active nullifiers are passed first, and the rest are zero-padded.

Inside the proof, the user must show that:

- each spent note existed in the note tree under the frozen archive
- those notes were not already nullified in the frozen archive
- spending those notes produces the published nullifiers
- the note values sum to `amount`
- the withdrawal is to `recipient`

Because the frozen archive itself cannot be updated, the L1 portal keeps an extra nullifier mapping:

```solidity
mapping(bytes32 nullifier => bool spent) isFrozenNoteNullifierSpent;
```

The effective nullifier set is therefore:

```
nullifiers in frozen archive
union
nullifiers spent through withdrawFrozenNotes
```

Before verifying the proof, the portal checks and marks the provided nullifiers in this mapping. This also catches duplicates naturally: if the same nullifier appears twice, the second occurrence sees the first one already marked and reverts. If the proof later fails, the whole transaction reverts, so the marks are rolled back.

The TEE also signs this frozen-note withdrawal. The signed digest is intentionally simple:

```
sha256(domain || archiveRoot || amount || recipient || nullifiers...)
```

We do not need to hash this into a field, because the digest is only used for ECDSA recovery on L1. The Noir verifier receives the public inputs directly.

**Why the two paths do not overlap unsafely**

If a user already initiated an L2 withdrawal before the freeze, then the withdrawal transaction consumed their source notes on L2. Those nullifiers are part of the proven archive if the withdrawal is accepted by the frozen recovery path. That means the same notes cannot also be used through `withdrawFrozenNotes`, because the proof must show they were not already nullified in the frozen archive.

If the withdrawal happened after the frozen proven checkpoint, then it is outside the frozen archive boundary and should not be accepted by `withdrawPendingMessage`.

So the paths are separated by what was proven at freeze time:

- already-proven L2 withdrawal message: use `withdrawPendingMessage`
- still-spendable frozen notes: use `withdrawFrozenNotes`

Both paths rely on the same frozen archive boundary, and normal withdrawals are disabled after freeze. This gives users a way out without requiring the old rollup to keep producing blocks.

### Emergencies

While the main need is for forced rollup migration is at the deployment of a new canonical rollup, it might also be used to handle emergencies. Here meaning that it is possible for some actor to kick off the freeze even without a new rollup being deployed. 

This could for example be if vulnerabilities of the mint or transfer code are found.

Note also that it is not possible to unfreeze. When a freeze have been enacted, people are forced to migrate. 

## Links

POC branch: https://github.com/AztecProtocol/aztec-packages/tree/lh/oxide-deposit-withdraw 

[What can an attacker that controls the private kernels do?](https://www.notion.so/What-can-an-attacker-that-controls-the-private-kernels-do-33da1f6b0e3580a49e5bd4fab16e836d?pvs=21) 

[Oxide: Simple Training Wheels Token Portal for Aztec](https://www.notion.so/Oxide-Simple-Training-Wheels-Token-Portal-for-Aztec-32fa1f6b0e3580bab152f4fa17497bf9?pvs=21) (previous version)