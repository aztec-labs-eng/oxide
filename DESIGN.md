# Oxide v2: Stateless TEE Training Wheels Token Portal for Aztec

## Problem

Aztec's ZK circuits may contain soundness bugs during alpha. A single exploit could let someone fabricate invalid state transitions: inflating balances, creating value from nothing, or double-spending. Since the L1 portal pools all depositor funds, one exploit drains everyone.

Oxide adds an independent verification layer: a TEE (trusted execution environment) that co-signs token operations after independently checking they are valid. The TEE and the ZK circuits are different codebases, different trust assumptions, and different attack surfaces. An attacker must compromise both simultaneously to steal funds.

## Assumptions

In this design, when we talk about "compromising Aztec" we imply compromising only the private part. We'll assume that everything performed on the sequencer side executes correctly, including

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
- The nullifier tree, partially. Anybody can write any value they want, but the rules of the tree are enforced by the committee, so no duplicate nullifiers can appear in tx effects.

We also assume the AWS Nitro hardware platform and root-of-trust certificate behave as advertised, and that any one TEE is honest as long as its measured code (PCR0) matches an allow-listed image. The enclave operator (the EC2 host) is untrusted.

## Known limitations

- The TEE validates a specific custom token contract logic only
- The token is purely private: no interactions with public state other than L1 deposits/withdrawals
- Authorization of transfers on the TEE side comes from knowledge of the NHK. If the L2 is compromised, traditional account-abstracted authorization no longer applies. Any balance owned by escrow contracts / key-compromised users relying entirely on account abstraction to authorize note transfers is immediately compromised.
- Notes are not autonomously composable; see [the big caveat](#the-big-caveat).

## Actors

| Actor                | Description                                                                                                                                                                                        |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **User**             | Holds private notes on L2. Initiates deposits, transfers, and withdrawals.                                                                                                                         |
| **Enclave**          | An AWS Nitro Enclave TEE that verifies operations and signs assertions. Stateless, processes one request at a time, retains nothing other than its signing keys. Anyone can run one.               |
| **Enclave operator** | The EC2 host running an enclave. Untrusted: only sees ciphertext on requests and a single plaintext "fetch attestation" RPC.                                                                       |
| **L1 Portal**        | Smart contract on Ethereum (`TEEPortal`) that escrows deposited funds, processes withdrawals, allow-lists enclave measurements, registers enclave signers, and exposes post-freeze recovery paths. |
| **Reward Pool**      | Smart contract on Ethereum pinned by the L1 Portal as the only caller allowed to submit tipped withdrawals and to drain accrued processor / prover tips from the portal's escrow.                  |
| **Asserted Token**   | L2 token contract. Integrated portal logic for simplicity.                                                                                                                                         |
| **Refund circuits**  | Standalone Noir circuits + Honk verifiers on L1 — one per refund flow — that let users recover funds directly from a frozen archive without any L2 cooperation.                                    |

## Core idea

The enclave enforces value conservation and prevents double spends in token operations. For each operation, it:

- Validates the inputs: each spent note carries a valid prior enclave signature, and each claimed deposit corresponds to a real L1→L2 message
- Validates the outputs: the sum of amounts on newly created notes and withdrawals equals the sum of amounts on spent notes and claimed deposits

The enclave is truly stateless. It doesn't communicate with the exterior, other than to receive user requests and answer them. It does not read state from L1 or L2. Due to those limitations, the enclave can't verify the validity by itself of spent notes or created notes. What it does, instead, is to include in the signature _validity conditions_ that downstream enclaves or, in the end, the L1 portal, need to verify.

The validity conditions the enclave signatures contain are:

- `anchorBlockHash`: the output we're signing over is only spendable if this anchor block hash is an ancestor to the current chain
- `requiredNullifiers`: the output is only spendable if it was created in a tx that included all these required nullifiers. Used for avoiding double spends cross-tx.
- `teeNotes`: the output is only spendable if it was created in a tx that bound itself to this set of notes. Used for avoiding double spends within one tx.
- `withdrawalMessageHashes`: the output is only spendable if it was created in a tx that bound itself to this set of withdrawals. Used for avoiding double spends within one tx.

(All of this will be more thoroughly described in sections below.)

The enclave uses `anchorBlockHash` to read data. For example, in order to validate the signature of previous enclaves over the notes being spent, it needs to be able to check that the public keys are in one of the parts of L2 state considered safe, like the public data tree (provided it's written by a public function with no trust on the private side).

As a simple example, consider a token transfer, where you are spending one note A and creating a note B. The enclave you contact will produce a signature that validates that note B is valid if a given `anchorBlockHash` is on the current chain, if the nullifier for note A is emitted in the tx, and the tx binds itself to the new note B only.

The enclave will produce that signature for note B based on some validations on note A:

- A was produced in a TX included in the state of `anchorBlockHash`
- The requester presented a signature from another approved enclave (checked in the public data tree at `anchorBlockHash`)
- The TX that produced it fulfilled all requisites about its own `anchorBlockHash` (via membership proof), `requiredNullifiers`, `teeNotes` and `withdrawalMessageHashes` (by looking at the tx effects)

Note here that there are two `anchorBlockHash` at play. The one that note A was signed over, and the one note B will be signed over. The enclave checks that A's `anchorBlockHash` is an ancestor to B's `anchorBlockHash`, chaining the events.

With that setup, we check on spend that the note A, being spent, was created following the same value conservation rules, and we sign over the rules to spend the new note B that will be created.

Upon receiving notes, users need to check that they were created following the rules (`requiredNullifiers`, etc.), to be sure that they will be able to contact later an enclave to spend them. The note sync code performs the same checks the enclave performs on spend.

### The big caveat

Since all these validations occur "after the fact", **this token is not composable autonomously**. You can't, for example, create a contract that gives you a different token in exchange for asserted token, since you can be sending notes that don't carry the appropriate signatures, or that don't follow the rules. Functionally, notes of the AssertedToken are considered to have "unconstrained note delivery".

## Setup

### L1

The `TEEPortal` contract needs some initialization parameters:

- A `Caps` configuration: per-tx limit, global bucket cap, and a refill rate
- It should be bound to a specific rollup version and L2 token address
- Auto-generated Honk verifiers for the refund circuits, one per refund flow

Enclave approval happens on-chain. Each registration verifies a Nitro attestation end-to-end against the AWS Nitro root CA via the on-chain `NitroValidator` and `CertManager`, and only binds an enclave if its PCR0 has been allow-listed. The owner's role is bootstrap-only: they approve a set of PCR0s during deployment, then **renounce** the ability to approve any further PCR0. Once renounced, the set of acceptable enclave images is final.

### L2

The `AssertedToken` contract performs some operations on construction:

- It receives the L1 portal address as a constructor parameter
- Its upgradeability delay is set to ~infinity. A compromised kernel could forge `msg.sender` on public calls and upgrade other contracts without their consent. By setting the upgradeability delay to ~infinity, we prevent that.

The contract maintains an `approved_signers` map in the public data tree. Entries are only ever written via the public `consume_signer_registration` function, which consumes a specific L1→L2 message minted by the L1 portal at TEE registration time. The contract only ever writes `true`; entries are never cleared.

### Enclave

The PCR0 (basically a code hash) of the enclave image binds to a specific deployment via build-time arguments:

- L1 portal address
- L2 token address
- L1 chain id
- L2 rollup version

Two consequences fall out of this: a single enclave image can only sign for one portal, and the L1 allow-list of PCR0 measurements implicitly fixes which deployment a given enclave can sign for.

Each enclave instance generates two keypairs once, at boot:

- a secp256k1 ECDSA keypair the enclave signs everything with — the per-note and per-withdrawal attestations the L2 token contract verifies inside the note handler, and the final L1 withdrawal / refund signatures the L1 portal recovers via ECDSA. Per-note signing uses Poseidon2 over the signed payload as the 32-byte ECDSA digest (cheap to recompute inside Noir); L1 finalisation signing uses SHA-256 over the finalisation preimage. The Noir verifier is a panic-free wrapper around the secp256k1 ECDSA blackbox, gated by an on-curve check at registration so the wrapper's preconditions hold.
- a P-256 keypair used as the long-lived HPKE recipient key of the sealed RPC channel (see below). The enclave runs all secret-dependent crypto through WebCrypto (OpenSSL) so timing-observable code paths stay out of the JS engine.

Both public keys are committed in the Nitro `user_data` field of the attestation as a single SHA-256 hash, so registration binds every key the enclave will ever use together. The enclave's L1 eth address is derivable from the secp256k1 pubkey via keccak and is therefore not separately bound.

### Sealed RPC channel

Because the enclave operator is untrusted, every client-to-enclave message is HPKE-sealed (RFC 9180 mode_base, DHKEM(P-256, HKDF-SHA256), HKDF-SHA256, AES-128-GCM) to the enclave's P-256 public key. The operator-side proxy is a pure passthrough; it only ever sees ciphertext.

There is exactly one RPC the enclave answers in plaintext: `getAttestation`, which returns the COSE-Sign1 Nitro attestation containing the two pubkeys and PCR0. A fresh attestation only proves that some PCR0 enclave generated a given set of keys, so the source of truth for whether the portal trusts a given signer is the L1 portal's binding map: only enclaves whose registration succeeded on L1 appear there. Users look up signers there before sealing requests to them.

### TEE registration

Registration of a new enclave on L1 is a multi-step process driven by anyone (typically the operator). It happens in stages because verifying a full Nitro attestation on-chain in a single transaction does not fit under the EIP-7883 per-tx gas limit. The conceptual steps are:

1. The owner has previously allow-listed the enclave's PCR0 measurement
2. The Nitro CA chain (root → cabundle intermediates → enclave leaf) is verified one cert at a time and cached
3. The COSE-Sign1 attestation body is hashed and verified against the cached leaf, also cached
4. A single inline `registerTee` call ties everything together: it reparses the attestation, asserts the PCR0 is allow-listed and recent, recomputes the `user_data` preimage from the caller-supplied keys and checks it against the attestation, verifies the secp256k1 pubkey is on-curve so the L2 verification wrapper's preconditions hold, derives the enclave's L1 eth address from the pubkey via keccak (used as the storage key for the binding and as the ECDSA-recover identity for L1 withdrawal signatures), stores the binding, and emits an L1→L2 message announcing the new signer

On L2, anyone can then consume that L1→L2 message into the `approved_signers` map. From that point on, the enclave is a peer signer to all already-registered enclaves.

### TEE signature verification on L1

Every L1-bound TEE signature is an ECDSA signature over a SHA-256 digest.
The portal rebuilds the digest preimage from its public inputs (always including a 1-byte `domain` tag naming the flow and, where the flow is anchored to L2 state, an `archiveRoot`), recovers the signer's L1 eth address via `ecrecover`, and asserts that address sits in the registered-enclave set populated by `registerTee`.
The `domain` tag (`WITHDRAWAL_FINALIZED` for normal withdrawal finalisation, distinct values for each refund flow) prevents a signature constructed for one operation from being replayed against another.

```text
   ╔══════════════════════════════════════════════════════╗
   ║  Public inputs (rebuilt by the L1 portal):           ║
   ║    domain, archiveRoot, ...flow-specific fields...   ║
   ╚══════════════════════════════════════════════════════╝

   ECDSA signature ──► H(domain, archiveRoot, ...flow-specific...)
                                        │
                                        │  ecrecover
                                        ▼
                                 enclave address
                                        │
                                        │  membership in
                                        ▼
                            registered-enclave set
```

This recipe applies uniformly to every L1 co-signature the portal checks: the per-withdrawal `WITHDRAWAL_FINALIZED` signature at normal withdrawal finalisation, and the per-flow refund signatures the portal checks alongside each refund circuit's Noir proof.
The per-flow diagrams later in this document show only how each flow rebuilds its digest preimage from its own public inputs.

## Deposit

To deposit, a user first derives a `recipientHash` which commits to the L2 recipient address in a way that is hiding to people seeing it on L1. The `messageSecret` here may be derived using fancy tricks from stealth addresses and ENS.

$$
\texttt{recipientHash} = \mathcal{H}(\texttt{DOMAIN} \,||\, \texttt{messageSecret} \,||\, \texttt{recipient})
$$

The `recipientHash` and `amount` are added as a cross-chain message to the L1 inbox. Per-portal-per-chain binding is carried by the L1→L2 message envelope itself (which embeds the L1 portal address, the L1 chain id, the L2 portal address, and the rollup version), so the same `recipientHash` on a different portal or chain produces a different message hash and cannot be claimed cross-portal. The `amount` is restricted by both a per-tx limit and a token-bucket global limit (`Caps`), which protect against unbounded escrow drainage on the deposit side. Withdrawals are intentionally uncapped.

Cross-chain messages on Aztec require a `secretHash` to consume (it's param of the Inbox contract); for Oxide we use a **protocol-wide constant** `PORTAL_CONSTANT_SECRET = 0`, hashed once.
The `secretHash` is normally consumed by proving knowledge of its preimage on L2, but we don't need that mechanism here because a secret is already folded into the `recipientHash` preimage.

A deposit is consumed by the first spend (transfer or withdrawal) that needs its value, atomically in the same transaction. For every deposit a spend consumes, the TEE is given:

- An anchor block hash where the L1L2 message is present
- The `messageSecret`, the `recipient`, and the `amount`
- A membership proof for the L1L2 message into the L1L2Message tree root of the anchor block hash

The TEE recomputes `recipientHash` and the message content hash, validates inclusion via the merkle proof, and derives the message's nullifier. It adds that nullifier to `requiredNullifiers` (preventing double-claim) and the deposited amount to a local `amountDeposited` accumulator. The deposited amount enters the balance invariant directly — the sum of created notes and withdrawals must equal the sum of spent notes and consumed deposits — so a deposit-funded spend produces only the outgoing and change notes, with no intermediate note for the deposit itself. See the next section for how the TEE signs over the resulting notes.

### Lazy claiming

Once the deposit's message is mirrored into L2 state, the wallet records it locally as an unclaimed deposit. Recording verifies the deposit is claimable: the wallet recomputes the message hash from the claim preimage (`messageSecret`, `recipient`, `amount`), verifies its membership in the L1→L2 message tree at a recent block, and checks that the claim nullifier does not exist.

The private balance reports notes plus recorded unclaimed deposits whose claim nullifiers remain unspent. A spend draws on both sources: it consumes notes and claims recorded deposits until the spent amount is covered. The token contract re-derives each claimed deposit's content hash in-circuit and consumes the corresponding L1→L2 message, so the recorded entry is only a hint and cannot forge a claim. The chain is the only source of truth for consumption. Both the balance read and the spend's deposit selection are pure reads over the recorded set: they count or select only deposits whose claim nullifier does not yet exist. A nullifier counts as existing once it has settled on chain and also while it is merely pending earlier in the current transaction, so a spend never re-selects a deposit it already claimed — a single transaction can carry several spends, and a spend can recurse, without claiming a deposit twice and without any pagination. Removing a consumed entry from the recorded set is pure housekeeping, performed only when the wallet records a new deposit; a transaction that is built but never included therefore leaves its deposits recorded and spendable.

## Transfer

The user wishes to transfer some notes. In order to do that, the user needs to spend previously produced and signed notes, and produce new ones. To know what will happen before asking the TEE, the user **simulates** the operation first: the contract reports off-chain effects detailing which notes were nullified and which were created.

With the knowledge of what will happen, the user chooses an `anchorBlockHash` and contacts an L2 node to collect the data the enclave will need for validating the operation. The per-note data to collect in order to spend is:

- All the effects of the tx hash where the note was received
- A membership proof of those effects → sponge blob hash → block header → archive root → `anchorBlockHash` (we'll call this a tx effects ancestor proof)
- The preimage of the spender's account address
- The spender's NHK
- The note preimage including the signature
- A membership proof of the spent note's signing block hash → current `anchorBlockHash`
- A membership proof `noteSignerPublicKey` → `publicDataTreeRoot` → current `anchorBlockHash`

With that information, the enclave can validate the spend, by checking:

- The owner address matches the address preimage passed in
- The NHK is the NHK of the address preimage passed in
- The tx effects ancestor proof is valid (the spent note's creation tx happened in the past of `anchorBlockHash`)
- The effects of the creation tx follow the rules
  - The siloed note hash that was signed produces exactly one unique note hash in the effects following protocol uniquefying rules
  - All logs prefixed by the known selector for `teeNotes` are collected, and their union contains the siloed note hash being spent
  - All logs prefixed by the known selector for `requiredNullifiers` are collected, and their union covers nullifiers all emitted in the tx
  - All logs prefixed by the known selector for `withdrawalMessageHashes` are collected, and their union is the set of L2→L1 messages emitted in the tx
  - Exactly one log prefixed by the known selector for `teeMetadata` carries the signer's public key and the `anchorBlockHash` it signed against
- The `teeMetadata.anchorBlockHash` of the note being spent is an ancestor of the current `anchorBlockHash`
- The spend signature is valid
- The public key of the signer is one of the L1-validated signers (by looking inside the public data tree at the operation's `anchorBlockHash`)

The check that `withdrawalMessageHashes` entries also appear as L2→L1 messages in the creation tx is important because the outbox tree inherits trust from the rollup circuits; if a circuit bug let someone fake an L2→L1 message, the TEE would still demand we have independently observed every withdrawal it has previously attested.

The enclave then performs the following flow:

- For each spend: validate as above, compute the nullifier and add it to a local set of `requiredNullifiers`, add the amount to `amountSpent`
- For each new note created: compute `amountCreated` and its `siloedNoteHash`
- Check `amountCreated == amountSpent` (extended to `amountCreated + amountWithdrawn == amountSpent + amountDeposited` once deposits/withdrawals are in the picture)
- Compute the siloed note hashes of new notes. For simplicity, `teeNotes` = `siloedNoteHashes`. If multiple TEE-signed token contracts shared a tx, `teeNotes` would be the union.
- For each new note, sign over (domain = NOTE):
  - `anchorBlockHash`
  - `tokenAddress`
  - `siloedNoteHash`
  - `requiredNullifiers`
  - `teeNotes`
  - `withdrawalMessageHashes`

The TEE returns `signatures`, `requiredNullifiers`, `teeNotes`, `withdrawalMessageHashes`, and its own `publicKey`.

The user attaches:

- For every created note, a signature by an enclave (embedded in the delivered note)
- Shared by all created notes: the **DA components** — `requiredNullifiers`, `teeNotes`, `withdrawalMessageHashes`, and `teeMetadata = (publicKey, anchorBlockHash)`. These are the per-tx commitments that future enclaves need when validating spends of the notes created here, so they must be available to anyone, hence unencrypted. We call them DA (data-availability) components because they are made publicly available alongside the tx.

The user puts capsules in for the per-note signatures so the contract can include them in the delivered note. The user also creates a multicall that emits the DA components as unencrypted private logs at the end of the tx.

The same contract code runs in both passes, and a strict-mode flag — supplied as a capsule — tells it which pass it is in. The simulation runs with strict mode off: the TEE has not signed anything yet, so the contract substitutes zeros wherever a signature capsule is missing, and the pass serves only to collect the off-chain effects.
Witness generation for the real transaction runs with strict mode on: a missing signature capsule aborts execution, so a broken signing flow fails loudly instead of producing a transaction whose notes carry zeroed signatures and would only be rejected later, when a recipient syncs them or an enclave is asked to co-sign their spend.

In order for the second (real) submission to produce the same siloed note hashes as the simulation, the contract uses as a source of note randomness a per-submission seed capsule hashed together with a monotonic note index. As long as we only add operations at the **end** of the call list in the second pass, the randomness sequence is bit-identical to the simulation, and the TEE-signed siloed note hashes slot in without reconciliation.

The user sends the tx. The recipient, on receiving the notes, runs sync code that performs the same checks the enclave would do on spend, to know that the notes are spendable and not bogus unsigned ones.

### Signature domain separation

A single per-note signature commits to the operation shape (`requiredNullifiers`, `teeNotes`, `withdrawalMessageHashes`) shared by every other signature in the same operation. Swap any of those arrays and every signature is invalid. A 1-byte `domain` field distinguishes note signatures (`NOTE = 0`) from withdrawal signatures (`WITHDRAWAL = 1`), so an attacker cannot replay a note signature as a withdrawal signature or vice versa, and the `tokenAddress` slot prevents replay across deployments.

## Withdrawal

Withdrawals are a two-step process. In the first step, the enclave creates signatures similar to a transfer covering the burn and any change note. In the second step, after the transaction is included, the enclave produces an L1 co-signature that the portal requires to release funds.

The co-signature is bound to a specific archive root. The L1 portal only validates the co-signature if that archive root is in a proven L2 checkpoint.

### Step 1: L2 withdrawal

This L2 withdrawal is similar to transfers; in fact, it shares the same signing entry point. When asked to sign a withdrawal, the enclave receives a set of input notes, optionally a change output note, and the withdrawal details — for each withdrawal, `(l1Recipient, amount, processorTip, proverTip)`. An operation may emit up to one L2→L1 message per protocol-allowed slot.

For each input note, the enclave performs **the same verification as transfers**.

The enclave checks value conservation: `sum(input amounts) == change amount + sum(withdrawal amounts)`. `processorTip` and `proverTip` are user-funded amounts the L1 portal deducts from `amount` at settlement to pay the parties that move the withdrawal forward; they live inside `amount`, so value conservation is checked against the gross figure.

For each withdrawal, the L2 contract folds a per-withdrawal `randomness` field into the withdraw content hash, alongside `(l1Recipient, amount, processorTip, proverTip)`. The value is prover-chosen and unconstrained by the circuit — the protocol only requires that two withdrawals in the same tx sharing the other four fields carry different `randomness`, so that each gets its own L2→L1 message hash and the L1 portal can release every payout. A prover who picks colliding `randomness` for two such withdrawals loses one of the payouts. The enclave receives `(l1Recipient, amount, processorTip, proverTip, randomness)` per withdrawal, computes the message hash, and adds it to `withdrawalMessageHashes`. Change notes' siloed note hashes go in `teeNotes`.

It then produces one standard NOTE-domain signature per change note, and one WITHDRAWAL-domain signature per withdrawal, each of which includes:

- `anchorBlockHash`
- `tokenAddress`
- `messageHash`
- `requiredNullifiers`
- `teeNotes`
- `withdrawalMessageHashes`

Per-withdrawal signatures share the operation-binding tail (`requiredNullifiers`, `teeNotes`, `withdrawalMessageHashes`); only `messageHash` differs, so the operation is atomically bound to its full withdrawal set.

The user submits the L2 transaction the same way as a transfer, publishing `requiredNullifiers`, `teeNotes`, and `withdrawalMessageHashes` as DA components.

### Step 2: L1 co-signature

After the transaction is included, the user collects data from an L2 node to convince an enclave that the L2 operation was performed faithfully. They pick a recent `archiveRoot` and collect:

- The tx effects of the L2 operation
- An ancestor tx-effects proof relative to `archiveRoot`
- The signature of the withdrawal
- For validating that signature, a proof that `signature.anchorBlockHash` is in `archiveRoot`
- A membership proof for `withdrawalSignerPublicKey` in the public data tree at `archiveRoot`

With that, an enclave can be convinced that the tx was executed faithfully, with the right required nullifiers, binding itself to the right `teeNotes` and `withdrawalMessageHashes`, and that another registered enclave signed the operation, inside a given archive root.

The enclave signs an ECDSA digest over (domain = WITHDRAWAL_FINALIZED), once per withdrawal being finalized:

- `archiveRoot`
- A `withdrawalId` that uniquely names this (operation, withdrawal) pair
- The L2-to-L1 message hash (which already folds in the per-withdrawal randomness)

The user submits each signature to L1 in a separate `withdraw` call, carrying the matching `(amount, processorTip, proverTip, randomness)` in the calldata so the portal can reconstruct the exact L2→L1 message hash the outbox holds. (The `withdrawalId` is also what the L1 portal uses as a replay key, independent of the outbox's own per-leaf consumption tracking.)

### L1 portal verification

When processing a withdrawal, the L1 portal performs four checks:

1. **Outbox check.** Verifies the L2→L1 message exists in the rollup's outbox. This is the rollup's own guarantee that the message was produced on L2.
2. **Enclave co-signature.** Verified using the recipe in [TEE signature verification on L1](#tee-signature-verification-on-l1), with `WITHDRAWAL_FINALIZED` as the `domain` tag.
3. **Archive root.** Checks that the enclave signed over an archive root that has been proven. This inherently verifies the whole history of funds that led to this withdrawal: enclaves sign over block hashes, chaining with previous ones, finally landing on an archive root the rollup has proven.
4. **Replay protection.** Checks that `withdrawalId` has not been consumed before, then marks it as consumed. Without this, an attacker who could inject L2→L1 messages on a compromised L2 could spend them multiple times by reusing the same signature against duplicate outbox leaves.

All must pass. The portal then transfers `amount - processorTip - proverTip` to the destination address. The two tip amounts stay in the portal's escrow and are paid out to the parties that moved the withdrawal forward — the processor that submitted the finalisation transaction and the prover whose proof first made the message consumable.

## Forced Rollup Migration

As part of the design, we need a migration path for when a new rollup replaces an old one.

The migration model is still explicit: users withdraw from the old rollup and deposit into the new one. The problem is that the old rollup might no longer be producing blocks. In that case users cannot rely on sending a new L2 transaction to withdraw in the usual way.

We decided not to solve this by keeping the old rollup alive with a committee. Instead, once the old rollup is no longer the one we want users to rely on, the L1 portal can be frozen and users can withdraw from L1 using data proven against the old rollup's last proven state.

The important rule is:

> Only proven data can be trusted to not be pruned.

So when the portal freezes, it snapshots the old rollup's last proven checkpoint. It stores:

- the last proven checkpoint number
- the epoch containing that checkpoint
- the archive root at that checkpoint
- the outbox hash for that checkpoint

This frozen archive becomes the trust anchor for recovery.

After the portal is frozen, normal operation stops. In particular, the regular `withdraw` and `deposit` paths are no longer accepted, because accepting normal and recovery paths simultaneously without a clear boundary can make the portal unbacked.

Freezing itself is permissionless **once the registry has switched to a new canonical rollup**: anyone can call it. The owner can also force a freeze, used to handle emergencies (mint/transfer vulnerabilities discovered, etc.). Freeze is one-shot — there is no unfreeze.

### Recovering stuck funds

There are then four refund paths for the stuck funds laid out in the following graphic:

![Flows of funds](./flows_of_funds.svg)

#### 1. Unprocessed Deposit Refund

This is for deposits whose L1→L2 message was posted to the inbox but never absorbed into an L2 block before the freeze.
The message has no L2 record, and the normal or the frozen deposit (see next section) flow can never run.

This refund flow must ensure that the message exists, that it was never absorbed, and that the L2 recipient — the only party who can prove ownership — has authorized this refund. Three checks combine to do that:

1. **Inbox membership.** The portal verifies a merkle proof that the message exists in the L1 inbox at the claimed leaf index, against the inbox root for the checkpoint containing that leaf. This is checked directly in Solidity because the message is, by definition, not in the frozen archive.

2. **Non-absorption.** The circuit and the TEE verify that provided block header is the right-most block header in the frozen archive and then assert that the message's leaf index sits at or beyond the `next_available_leaf_index` of that header's L1→L2 message tree:

   ```
   messageLeafIndex >= blockHeader.l1ToL2MessageTree.nextAvailableLeafIndex
   ```

   Any message at or beyond that index had not yet been pulled into L2 at freeze time.

3. **Recipient authorization.** The TEE and the circuit recompute the deposit's content hash from `(messageSecret, recipient, amount)`, derives the L1→L2 message hash from it, and assert it equals the public-input `messageHash`.
   It then verifies a signature under a key from the L2 recipient's address preimage over $(\texttt{messageHash}, \texttt{l1Recipient})$.
   Binding `l1Recipient` into the signed payload prevents anyone who sees the signature from replaying it to a different L1 destination.

With this authorization check a leak of the full message preimage is not enough to steal the funds.

Once the portal verifies the Noir proof and the TEE signature (both over the same public inputs, the latter using the recipe in [TEE signature verification on L1](#tee-signature-verification-on-l1)) it releases `amount - processorTip` to `l1Recipient` and retains the tip in escrow for the Reward Pool to drain. Refunds with a non-zero `processorTip` are accepted only when dispatched through the Reward Pool's `processWithdrawal` entrypoint; direct refund calls must carry `processorTip == 0`.

The unprocessed-deposit and frozen-deposit refund paths share a single spent-nullifier set indexed by the per-deposit siloed nullifier — the same nullifier the L2 claim would have emitted.
This acts as a defense-in-depth secondary check preventing double spend across the 2 paths.

##### Visualization of derivation up to the "root of trust"

Every piece of input data the circuit, TEE, and portal consume anchors back to one of two roots: the L1 inbox root at the checkpoint containing the message leaf, and `frozenArchiveRoot`:

```text
   ╔════════════════════════════════════════════════╗
   ║  Public inputs  (pinned by L1 portal):         ║
   ║    frozenArchiveRoot, inboxRoot, l1Portal,     ║
   ║    l2Token, amount, processorTip, l1Recipient, ║
   ║    chainId, rollupVersion, messageLeafIndex    ║
   ║                                                ║
   ║  Public output:  siloedNullifier               ║
   ╚════════════════════════════════════════════════╝

      ╔═══════════════╗         ╔═════════════════════╗
      ║   inboxRoot   ║         ║  frozenArchiveRoot  ║
      ╚═══════╤═══════╝         ╚══════════╤══════════╝
              │ inbox sibling              │ archive sibling path
              │ path at                    ▼
              │ messageLeafIndex°     blockHeader
              │                            │
              │                            ▼
              │                     l1ToL2MessageTree
              │                            │
              │                            ▼
              │                  nextAvailableLeafIndex
              │                            │
              │                  (messageLeafIndex° >=
              │                   nextAvailableLeafIndex)
              ▼
        messageHash ──────────────────► ╔═════════════════╗
              ║                         ║ siloedNullifier ║
              ║                         ╚═════════════════╝
              ║                           silo(l2Token°, messageHash)
              ║
              ║  H(contentHash, l1Portal°,
              ║    chainId°, l2Token°,
              ║    rollupVersion°)
              ▼
         contentHash
              ║
              ║  H(recipientHash, amount°)
              ▼
        recipientHash
              ║
              ║  H(DOMAIN, messageSecret, recipient)
              ▼
           recipient
              ║
              ║  H(publicKeys, partialAddress)
              ▼
          publicKeys
              │
              ▼
             TPK
              │
              │  verifies
              ▼
        signature over
        H(messageHash, l1Recipient°)
```

> _Public inputs appear in the diagram either inside a double-line box (`╔═╗`) when they enter at a single point, or inline with a `°` suffix when they participate in multiple derivations._

The two chains descend from different roots. The left chain proves the message exists in the L1 inbox.
The right chain proves non-absorption.
The signature branch ties the L2 `recipient` opened from the message preimage to `TPK`, with `l1Recipient` pinned as a public input so the proof cannot be replayed to a different L1 destination.

#### 2. Frozen Deposit Refund

This is for deposits whose L1→L2 message was absorbed into the L2 state before the freeze, but which no L2 spend ever consumed.
The message sits in the frozen archive's L1→L2 message tree, and the user can no longer consume it on L2.

This refund flow must ensure that the message is in the frozen archive, that no L2 claim ever consumed it, and that the L2 recipient — the only party who can prove ownership — has authorized this refund.

A Noir circuit and the TEE perform these 3 checks:

1. **Message inclusion.** The circuit recomputes the L1→L2 message hash from `(messageSecret, recipient, amount, l1Portal, chainId, l2Token, rollupVersion, messageLeafIndex)` and proves it sits at `messageLeafIndex` in the L1→L2 message tree of the frozen tip block header.

2. **Non-claim.** The circuit derives the per-deposit siloed nullifier that an L2 claim would emit and proves it is absent from the frozen tip's nullifier tree.
   If the deposit had been claimed on L2 before the freeze, that nullifier would exist and the proof would fail.

3. **Recipient authorization.** The circuit and the TEE each verify a signature under a key from the L2 recipient's address preimage over $(\texttt{messageHash}, \texttt{l1Recipient})$.
   Binding `l1Recipient` into the signed payload prevents anyone who sees the signature from replaying it to a different L1 destination, so a leak of the full deposit message preimage is not enough to steal the funds.

The portal pins both `l1Portal` and `frozenArchiveRoot` as public inputs from its own storage rather than trusting the prover for them.
Pinning `l1Portal` to `address(this)` is what closes the cross-portal drain attack: without it, anyone could deploy a contract that pushes a deposit-shaped leaf into the inbox under their own L1 actor, then submit the resulting proof against a victim portal whose escrow they want to drain.

Once the portal verifies the Noir proof and the TEE signature (the latter using the recipe in [TEE signature verification on L1](#tee-signature-verification-on-l1)) it releases `amount - processorTip` to `l1Recipient` and retains the tip in escrow for the Reward Pool to drain. Refunds with a non-zero `processorTip` are accepted only when dispatched through the Reward Pool's `processWithdrawal` entrypoint; direct refund calls must carry `processorTip == 0`.

The frozen-deposit and unprocessed-deposit refund paths share a single spent-nullifier set indexed by the per-deposit siloed nullifier — the same nullifier the L2 claim would have emitted.
This acts as a defense-in-depth secondary check preventing double spend across the 2 paths.

##### Visualization of derivation up to the "root of trust"

Every piece of input data the circuit and TEE consumes anchors back to `frozenArchiveRoot`:

```text
   ╔════════════════════════════════════════════════╗
   ║  Public inputs  (pinned by L1 portal):         ║
   ║    frozenArchiveRoot, l1Portal, l2Token,       ║
   ║    amount, processorTip, l1Recipient, chainId, ║
   ║    rollupVersion, messageLeafIndex             ║
   ║                                                ║
   ║  Public output:  siloedNullifier               ║
   ╚════════════════════════════════════════════════╝

              ╔═════════════════════╗
              ║  frozenArchiveRoot  ║
              ╚══════════╤══════════╝
                         │  archive sibling path
                         ▼
                    blockHeader
                  ┌──────┴──────┐
                  ▼             ▼
         l1l2MsgTreeRoot   nullifierTreeRoot
                  │             │
        (membership at     (non-membership)
         messageLeafIndex°)     │
                  │             ▼
                  ▼        ╔═════════════════╗
            messageHash    ║ siloedNullifier ║
                  ║        ╚═════════════════╝
                  ║          silo(l2Token°, messageHash)
                  ║
                  ║  H(contentHash, l1Portal°,
                  ║    chainId°, l2Token°,
                  ║    rollupVersion°)
                  ▼
             contentHash
                  ║
                  ║  H(recipientHash, amount°)
                  ▼
            recipientHash
                  ║
                  ║  H(DOMAIN, messageSecret, recipient)
                  ▼
               recipient
                  ║
                  ║  H(publicKeys, partialAddress)
                  ▼
              publicKeys
                  │
                  ▼
                 TPK
                  │
                  │  verifies
                  ▼
            signature over
            H(messageHash, l1Recipient°)
```

> _Public inputs appear in the diagram either inside a double-line box (`╔═╗`) when they enter at a single point, or inline with a `°` suffix when they participate in multiple derivations._

The two parallel chains (left: the message sits in the L1→L2 message tree at `messageLeafIndex`; right: its derived nullifier is absent from the nullifier tree) both descend from `blockHeader` and meet at `messageHash`, since the nullifier is just a silo of the same `messageHash` the left chain verified. The signature branch ties the L2 `recipient` opened from the message preimage to `TPK`, with `l1Recipient` pinned as a public input so the proof cannot be replayed to a different L1 destination.

#### 3. Frozen Notes Refund

This is for notes that were created on L2 before the freeze and never spent.
The rollup is frozen so the owner can no longer submit an L2 withdrawal, but the note's siloed hash sits in the frozen archive and its nullifier does not.

This refund flow must ensure that each note was created following the rules an enclave enforces on spend, that none have already been nullified, that their amounts sum to the refund the portal will release, and that the note owner has authorized this refund.
A Noir circuit and the TEE together perform these four checks (both are anchored to the frozen archive tip):

1. **Valid creation.** The TEE runs the same per-input-note verification it does on transfers and withdrawals: the siloed note hash appears in the tx effects of an ancestor of the frozen tip, the creation tx committed to its `requiredNullifiers`, `teeNotes`, and `withdrawalMessageHashes`, an enclave signed the note against an `anchorBlockHash` ancestor of the frozen tip, and that signer's public key is in the public data tree at that anchor.
   The circuit proves the note's unique hash sits in the frozen tip's note hash tree.

2. **Non-spend.** The circuit and the TEE each derive every note's nullifier and prove it is absent from the frozen tip's nullifier tree.

3. **Value conservation.** A single proof can refund several of the owner's notes at once.
   The circuit and the TEE each sum the verified notes' amounts and assert the result equals the `amount` public input the portal releases.
   Recomputing it on both sides prevents a prover from inflating the payout beyond the face value of the notes actually checked.

4. **Owner authorization.** The circuit and the TEE each verify a per-note signature under a key from the note owner's address preimage over $(\texttt{uniqueNoteHash}, \texttt{l1Recipient})$.
   Binding `l1Recipient` into the signed payload prevents anyone who learns the note preimage from replaying the refund to a different L1 destination, so a leak of the note material is not enough to steal the funds.

The portal pins both `l1Portal` and `frozenArchiveRoot` as public inputs from its own storage rather than trusting the prover, closing the same cross-portal drain attack described in the frozen deposit refund path.

Once the portal verifies the Noir proof and the TEE signature (the latter using the recipe in [TEE signature verification on L1](#tee-signature-verification-on-l1)) it releases `amount - processorTip` to `l1Recipient` and retains the tip in escrow for the Reward Pool to drain. Refunds with a non-zero `processorTip` are accepted only when dispatched through the Reward Pool's `processWithdrawal` entrypoint; direct refund calls must carry `processorTip == 0`.
The portal records each consumed per-note nullifier so the same note cannot be refunded twice.

##### Visualization of derivation up to the "root of trust"

Every piece of input data the circuit and TEE consumes anchors back to `frozenArchiveRoot`:

```text
   ╔════════════════════════════════════════════╗
   ║  Public inputs  (pinned by L1 portal):     ║
   ║    frozenArchiveRoot, l2Token, amount,     ║
   ║    processorTip, l1Recipient, chainId,     ║
   ║    rollupVersion                           ║
   ║                                            ║
   ║  Public output:  siloedNullifier[i]        ║
   ╚════════════════════════════════════════════╝

              ╔═════════════════════╗
              ║  frozenArchiveRoot  ║
              ╚══════════╤══════════╝
                         │  archive sibling path
                         ▼
                    blockHeader
                  ┌──────┴──────┐
                  ▼             ▼
        noteHashTreeRoot   nullifierTreeRoot
                  │             │
            (membership)   (non-membership)
                  │             │
                  ▼             ▼
          siloedNoteHash   ╔═════════════════╗
                  ║        ║ siloedNullifier ║
                  ║        ╚═════════════════╝
                  ║             ║
                  ║  H(amount°, ║  silo(l2Token°,
                  ║   owner,    ║       H(siloedNoteHash, NHK_app))
                  ║   slot,     ║
                  ║   rand)     ║  NHK_app = derive(NHK, l2Token°)
                  ▼             ║
                owner           ║
                  ║             ║
                  ║  H(publicKeys, partialAddress)
                  ▼             ║
             publicKeys         ║
             ┌────┴────┐        ║
             ▼         ▼        ║
            NPK       TPK       ║
             ▲         │        ║
             │         │   derive(NHK) == NPK
          derive       │        ║
             │         │        ║
            NHK ═══════╪════════╝
                       │
                       │  verifies
                       ▼
              signature over
              H(uniqueNoteHash, l1Recipient°)
```

> _Public inputs appear in the diagram either inside a double-line box (`╔═╗`) when they enter at a single point, or inline with a `°` suffix when they participate in multiple derivations._

`amount` is additionally constrained to equal the sum of the input notes' amounts. `chainId` and `rollupVersion` are bound to the proof only for cross-chain / cross-rollup replay protection and do not feed any derivation, so they do not appear in the chain above.

The two parallel chains (left: the note is in the note hash tree; right: its nullifier is not in the nullifier tree) both descend from `blockHeader`. The right chain is only meaningful because `NHK` is forced to be the owner's key. The signature branch reuses the same binding via `TPK`, with `l1Recipient` pinned as a public input so the proof cannot be replayed to a different L1 destination.

#### 4. Withdrawal Refund

This is for withdrawals that were already initiated on L2 before the freeze, but were not yet claimed on L1.

(Note that unlike the other 3 refund cases this one doesn't need any special Noir circuit because the L2 has already processed the withdrawal.)

In this case the L1 portal still consumes that message through the normal outbox but we need to add some extra logic on top of the standard withdraw flow because Outbox works on a per-epoch basis but the rollup freeze mechanism works on per-checkpoint basis. So we add an extra check for the messages that landed within the frozen epoch - we need to verify that the message landed in the frozen checkpoint or before.

We do so by a merkle proof against the epoch out hash accumulated up to and including the freeze checkpoint (the portal records that accumulated value at freeze time and we refer to it as `epochOutHashAtFreezeTime`).
If the merkle proof passes the withdrawal managed to get included in the Outbox before the freeze happened.

This check uses the same `leafIndex` for both paths but the sibling paths may differ because the live outbox state can continue changing after the freeze. That gives us the same occurrence under the frozen boundary, while still letting `OUTBOX.consume` mark the message consumed in the usual way.

So the shape is roughly:

```solidity
require(epoch <= frozenEpoch);

if (epoch == frozenEpoch) {
  require(frozenPath.length == currentPath.length);
  MerkleVerify(messageHash, leafIndex, frozenPath, epochOutHashAtFreezeTime);
}

OUTBOX.consume(message, epoch, leafIndex, currentPath);
```

The TEE signature is checked against the frozen archive root. This ensures the withdrawal operation itself was anchored in the proven frozen archive.

##### Visualization of derivation up to the "root of trust"

Every piece of input data the portal and TEE consume anchors back to one of two pinned snapshots: `epochOutHashAtFreezeTime` and `frozenArchiveRoot` (both recorded by the portal at freeze time), together with `currentOutHash` (the live outbox state for the consumed epoch, read from the rollup at consume time):

```text
   ╔════════════════════════════════════════════════════════════╗
   ║  Public inputs  (pinned by L1 portal / outbox):            ║
   ║    frozenArchiveRoot, epochOutHashAtFreezeTime,            ║
   ║    frozenEpoch, currentOutHash, epoch, leafIndex,          ║
   ║    l1Recipient, amount, processorTip, proverTip,           ║
   ║    randomness, withdrawalId                                ║
   ║                                                            ║
   ║  Replay key:  withdrawalId                                 ║
   ╚════════════════════════════════════════════════════════════╝

   ╔═════════════════╗   ╔════════════════════════════╗   ╔═════════════════════╗
   ║  currentOutHash ║   ║  epochOutHashAtFreezeTime  ║   ║  frozenArchiveRoot  ║
   ╚════════╤════════╝   ╚═══════════╤════════════════╝   ╚══════════╤══════════╝
            │ currentPath at         │ frozenPath at                 │
            │ leafIndex°             │ leafIndex°                    │  used as
            │                        │ (only when                    │  archiveRoot°
            │                        │  epoch° == frozenEpoch)       │
            ▼                        ▼                               │
        messageHash ◄────────── messageHash                          │
            ║                                                        │
            ║  H(l1Recipient°, amount°,                              │
            ║    processorTip°, proverTip°, randomness)              │
            ▼                                                        │
   (l1Recipient°, amount°, processorTip°, proverTip°, randomness)    │
                                                                     ▼
                                                           H(WITHDRAWAL_FINALIZED,
                                                             archiveRoot°,
                                                             withdrawalId°,
                                                             messageHash°)
```

> _Public inputs appear in the diagram either inside a double-line box (`╔═╗`) when they enter at a single point, or inline with a `°` suffix when they participate in multiple derivations._

`frozenEpoch`, `epoch`, and `leafIndex` are folded in via the `epoch == frozenEpoch` gate and the two outbox-path verifications rather than as standalone derivation steps. `withdrawalId` doubles as the portal's replay key, independent of the outbox's own per-leaf consumption tracking.

Three chains descend from the three roots. The left chain is the standard outbox consume: a sibling path under `currentOutHash` at `leafIndex` lands on `messageHash`, which the portal rebuilds from `(l1Recipient, amount, processorTip, proverTip, randomness)`.
The middle chain is the frozen-boundary check, active only when `epoch == frozenEpoch`: a sibling path under `epochOutHashAtFreezeTime` at the same `leafIndex` must also land on the same `messageHash`, guaranteeing the message occurrence existed at the frozen checkpoint and was not injected into a live post-freeze outbox state.
The right chain ties the withdrawal to the frozen archive itself: the enclave's ECDSA digest binds `frozenArchiveRoot` as the `archiveRoot` field. The portal then verifies the signature using the recipe in [TEE signature verification on L1](#tee-signature-verification-on-l1).

For epochs after the frozen epoch, we simply revert.
