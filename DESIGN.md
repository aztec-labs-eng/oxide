# Oxide v2: Stateless TEE Training Wheels Token Portal for Aztec

## Problem

Aztec's ZK circuits may contain soundness bugs during alpha. A single exploit could let someone fabricate invalid state transitions: inflating balances, creating value from nothing, or double-spending. Since the L1 bridge pools all depositor funds, one exploit drains everyone.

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
| **L1 Bridge**        | Smart contract on Ethereum (`TEEPortal`) that escrows deposited funds, processes withdrawals, allow-lists enclave measurements, registers enclave signers, and exposes post-freeze recovery paths. |
| **Asserted Token**   | L2 token contract. Integrated bridging logic for simplicity.                                                                                                                                       |
| **Escape door**      | Standalone Noir circuits + Honk verifiers on L1 — one per forced-exit flavor — that let users recover funds directly from a frozen archive without any L2 cooperation.                             |

## Core idea

The enclave checks conservation of value in token operations and prevents double spends. In order to do that, it:

- Validates spent notes and deposits
- Validates newly created notes against spends and exits

The enclave is truly stateless. It doesn't communicate with the exterior, other than to receive user requests and answer them. It does not read state from L1 or L2. Due to those limitations, the enclave can't verify the validity by itself of spent notes or created notes. What it does, instead, is to include in the signature _validity conditions_ that downstream enclaves or, in the end, the L1 portal, need to verify.

The validity conditions the enclave signatures contain are:

- `anchorBlockHash`: the output we're signing over is only spendable if this anchor block hash is an ancestor to the current chain
- `requiredNullifiers`: the output is only spendable if it was created in a tx that included all these required nullifiers. Used for avoiding double spends cross-tx.
- `teeNotes`: the output is only spendable if it was created in a tx that bound itself to this set of notes. Used for avoiding double spends within one tx.
- `exitMessageHashes`: the output is only spendable if it was created in a tx that bound itself to this set of exits. Used for avoiding double spends within one tx.

The enclave uses `anchorBlockHash` to read data. For example, in order to validate the signature of previous enclaves over the notes being spent, it needs to be able to check that the public keys are in one of the parts of L2 state considered safe, like the public data tree (provided it's written by a public function with no trust on the private side).

As a simple example, consider a token transfer, where you are spending one note A and creating a note B. The enclave you contact will produce a signature that validates that note B is valid if a given `anchorBlockHash` is on the current chain, if the nullifier for note A is emitted in the tx, and the tx binds itself to the new note B only.

The enclave will produce that signature for note B based on some validations on note A:

- A was produced in a TX ancestor to `anchorBlockHash`
- The requester presented a signature from another approved enclave (checked in the public data tree at `anchorBlockHash`)
- The TX that produced it fulfilled all requisites about its own `anchorBlockHash` (via membership proof), `requiredNullifiers`, `teeNotes` and `exitMessageHashes` (by looking at the tx effects)

Note here that there are two `anchorBlockHash` at play. The one that note A was signed over, and the one note B will be signed over. The enclave checks that A's `anchorBlockHash` is an ancestor to B's `anchorBlockHash`, chaining the events.

With that setup, we check on spend that the note A, being spent, was created following the same value conservation rules, and we sign over the rules to spend the new note B that will be created.

Upon receiving notes, users need to check that they were created following the rules (`requiredNullifiers`, etc.), to be sure that they will be able to contact later an enclave to spend them. The note sync code performs the same checks the enclave performs on spend.

### The big caveat

Since all these validations occur "after the fact", **this token is not composable autonomously**. You can't, for example, create a contract that gives you a different token in exchange for asserted token, since you can be sending notes that don't carry the appropriate signatures, or that don't follow the rules. Functionally, notes of the AssertedToken are considered to have "unconstrained note delivery".

## Setup

### L1

The `TEEPortal` contract needs some initialization parameters:

- A pluggable compliance contract that gates `deposit` callers (expected to be a Predicate-style allow-list)
- A `Caps` configuration: per-tx limit, global bucket cap, and a refill rate
- It should be bound to a specific rollup version and L2 token address
- Auto-generated Honk verifiers for the escape-door circuits, one per forced-exit flavor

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

Two consequences fall out of this: a single enclave image can only sign for one bridge, and the L1 allow-list of PCR0 measurements implicitly fixes which deployment a given enclave can sign for.

Each enclave instance generates two keypairs once, at boot:

- a secp256k1 ECDSA keypair the enclave signs everything with — the per-note and per-exit attestations the L2 token contract verifies inside the note handler, and the final L1 withdrawal / escape-door signatures the L1 portal recovers via ECDSA. Per-note signing uses Poseidon2 over the signed payload as the 32-byte ECDSA digest (cheap to recompute inside Noir); L1 finalisation signing uses SHA-256 over the finalisation preimage. The Noir verifier is a panic-free wrapper around the secp256k1 ECDSA blackbox, gated by an on-curve check at registration so the wrapper's preconditions hold.
- an X25519 keypair used as the long-lived recipient key of the sealed RPC channel (see below).

Both public keys are committed in the Nitro `user_data` field of the attestation as a single SHA-256 hash, so registration binds every key the enclave will ever use together. The enclave's L1 eth address is derivable from the secp256k1 pubkey via keccak and is therefore not separately bound.

### Sealed RPC channel

Because the enclave operator is untrusted, every client-to-enclave message is HPKE-sealed (RFC 9180 mode_base, DHKEM(X25519, HKDF-SHA256), HKDF-SHA256, ChaCha20-Poly1305) to the enclave's X25519 public key. The operator-side proxy is a pure passthrough; it only ever sees ciphertext.

There is exactly one RPC the enclave answers in plaintext: `getAttestation`, which returns the COSE-Sign1 Nitro attestation containing the two pubkeys and PCR0. A fresh attestation only proves that some PCR0 enclave generated a given set of keys, so the source of truth for whether the bridge trusts a given signer is the L1 portal's binding map: only enclaves whose registration succeeded on L1 appear there. Users look up signers there before sealing requests to them.

### TEE registration

Registration of a new enclave on L1 is a multi-step process driven by anyone (typically the operator). It happens in stages because verifying a full Nitro attestation on-chain in a single transaction does not fit under the EIP-7883 per-tx gas limit. The conceptual steps are:

1. The owner has previously allow-listed the enclave's PCR0 measurement
2. The Nitro CA chain (root → cabundle intermediates → enclave leaf) is verified one cert at a time and cached
3. The COSE-Sign1 attestation body is hashed and verified against the cached leaf, also cached
4. A single inline `registerTee` call ties everything together: it reparses the attestation, asserts the PCR0 is allow-listed and recent, recomputes the `user_data` preimage from the caller-supplied keys and checks it against the attestation, verifies the secp256k1 pubkey is on-curve so the L2 verification wrapper's preconditions hold, derives the enclave's L1 eth address from the pubkey via keccak (used as the storage key for the binding and as the ECDSA-recover identity for L1 withdrawal signatures), stores the binding, and emits an L1→L2 message announcing the new signer

On L2, anyone can then consume that L1→L2 message into the `approved_signers` map. From that point on, the enclave is a peer signer to all already-registered enclaves.

## Deposit

To deposit, a user first derives a `recipientHash` which commits to the L2 recipient address in a way that is hiding to people seeing it on L1. The `sharedSecret` here may be derived using fancy tricks from stealth addresses and ENS.

$$
\texttt{recipientHash} = \mathcal{H}(\texttt{DOMAIN} \,||\, \texttt{sharedSecret} \,||\, \texttt{recipient})
$$

The `recipientHash` and `amount` are added as a cross-chain message to the L1 inbox. Per-portal-per-chain binding is carried by the L1→L2 message envelope itself (which embeds the L1 portal address, the L1 chain id, the L2 bridge address, and the rollup version), so the same `recipientHash` on a different portal or chain produces a different message hash and cannot be claimed cross-bridge. The `amount` is restricted by both a per-tx limit and a token-bucket global limit (`Caps`), which protect against unbounded escrow drainage on the deposit side. Withdrawals are intentionally uncapped.

Furthermore, the transaction is only accepted at the L1 contract if the depositor passes a pluggable compliance check, expected to be Predicate-style.

Cross-chain messages on Aztec require a `secretHash` to consume; for Oxide we use a **protocol-wide constant** `BRIDGE_CONSTANT_SECRET = 0`, hashed once. There is no per-deposit secret to coordinate between L1 and L2.

When the user wants to claim the deposit, they request a signature from a TEE. The user provides:

- An anchor block hash where the L1L2 message is present
- The `sharedSecret`, the `recipient`, and the `amount`
- A membership proof for the L1L2 message into the L1L2Message tree root of the anchor block hash

The TEE recomputes `recipientHash` and the message content hash, validates inclusion via the merkle proof, and derives the message's nullifier. It adds that nullifier to `requiredNullifiers` (preventing double-claim) and the deposited amount to a local `amountBridged` accumulator that will be matched against created notes in the same operation. See the next section for how the TEE signs over the resulting notes.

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
  - All logs prefixed by the known selector for `exitMessageHashes` are collected, and their union is the set of L2→L1 messages emitted in the tx
  - Exactly one log prefixed by the known selector for `teeMetadata` carries the signer's public key and the `anchorBlockHash` it signed against
- The `teeMetadata.anchorBlockHash` of the note being spent is an ancestor of the current `anchorBlockHash`
- The spend signature is valid
- The public key of the signer is one of the L1-validated signers (by looking inside the public data tree at the operation's `anchorBlockHash`)

The check that `exitMessageHashes` entries also appear as L2→L1 messages in the creation tx is important because the outbox tree inherits trust from the rollup circuits; if a circuit bug let someone fake an L2→L1 message, the TEE would still demand we have independently observed every exit it has previously attested.

The enclave then performs the following flow:

- For each spend: validate as above, compute the nullifier and add it to a local set of `requiredNullifiers`, add the amount to `amountSpent`
- For each new note created: compute `amountCreated` and its `siloedNoteHash`
- Check `amountCreated == amountSpent` (extended to `amountCreated + amountExited == amountSpent + amountBridged` once deposits/exits are in the picture)
- Compute the siloed note hashes of new notes. For simplicity, `teeNotes` = `siloedNoteHashes`. If multiple TEE-signed token contracts shared a tx, `teeNotes` would be the union.
- For each new note, sign over (domain = NOTE):
  - `anchorBlockHash`
  - `tokenAddress`
  - `siloedNoteHash`
  - `requiredNullifiers`
  - `teeNotes`
  - `exitMessageHashes`

The TEE returns `signatures`, `requiredNullifiers`, `teeNotes`, `exitMessageHashes`, and its own `publicKey`.

The user attaches:

- For every created note, a signature by an enclave (embedded in the delivered note)
- Shared by all created notes: the **DA components** — `requiredNullifiers`, `teeNotes`, `exitMessageHashes`, and `teeMetadata = (publicKey, anchorBlockHash)`. These are the per-tx commitments that future enclaves need when validating spends of the notes created here, so they must be available to anyone, hence unencrypted. We call them DA (data-availability) components because they are made publicly available alongside the tx.

The user puts capsules in for the per-note signatures so the contract can include them in the delivered note. The user also creates a multicall that emits the DA components as unencrypted private logs at the end of the tx.

In order for the second (real) submission to produce the same siloed note hashes as the simulation, the contract uses as a source of note randomness a per-submission seed capsule hashed together with a monotonic note index. As long as we only add operations at the **end** of the call list in the second pass, the randomness sequence is bit-identical to the simulation, and the TEE-signed siloed note hashes slot in without reconciliation.

The user sends the tx. The recipient, on receiving the notes, runs sync code that performs the same checks the enclave would do on spend, to know that the notes are spendable and not bogus unsigned ones.

### Signature domain separation

A single per-note signature commits to the operation shape (`requiredNullifiers`, `teeNotes`, `exitMessageHashes`) shared by every other signature in the same operation. Swap any of those arrays and every signature is invalid. A 1-byte `domain` field distinguishes note signatures (`NOTE = 0`) from exit signatures (`EXIT = 1`), so an attacker cannot replay a note signature as an exit signature or vice versa, and the `tokenAddress` slot prevents replay across deployments.

## Withdrawal

Withdrawals are a two-step process. In the first step, the enclave creates signatures similar to a transfer covering the burn and any change note. In the second step, after the transaction is included, the enclave produces an L1 co-signature that the bridge requires to release funds.

The co-signature is bound to a specific archive root. The L1 bridge only validates the co-signature if that archive root is in a proven L2 checkpoint.

### Step 1: L2 exit

This L2 exit is similar to transfers; in fact, it shares the same signing entry point. When asked to sign a withdrawal, the enclave receives a set of input notes, optionally a change output note, and the withdrawal details — for each exit, `(amount, l1Recipient)`. An operation may emit up to one L2→L1 message per protocol-allowed slot.

For each input note, the enclave performs **the same verification as transfers**.

The enclave checks value conservation: `sum(input amounts) == change amount + sum(exit amounts)`.

For each exit, the L2 contract folds a per-exit `randomness` field into the withdraw content hash, alongside `(l1Recipient, amount)`. The value is prover-chosen and unconstrained by the circuit — the protocol only requires that two exits in the same tx sharing `(l1Recipient, amount)` carry different `randomness`, so that each gets its own L2→L1 message hash and the L1 portal can release every payout. A prover who picks colliding `randomness` for two such exits loses one of the payouts. The enclave receives `(l1Recipient, amount, randomness)` per exit, computes the message hash, and adds it to `exitMessageHashes`. Change notes' siloed note hashes go in `teeNotes`.

It then produces one standard NOTE-domain signature per change note, and one EXIT-domain signature per exit, each of which includes:

- `anchorBlockHash`
- `tokenAddress`
- `messageHash`
- `requiredNullifiers`
- `teeNotes`
- `exitMessageHashes`

Per-exit signatures share the operation-binding tail (`requiredNullifiers`, `teeNotes`, `exitMessageHashes`); only `messageHash` differs, so the operation is atomically bound to its full exit set.

The user submits the L2 transaction the same way as a transfer, publishing `requiredNullifiers`, `teeNotes`, and `exitMessageHashes` as DA components.

### Step 2: L1 co-signature

After the transaction is included, the user collects data from an L2 node to convince an enclave that the L2 operation was performed faithfully. They pick a recent `archiveRoot` and collect:

- The tx effects of the L2 operation
- An ancestor tx-effects proof relative to `archiveRoot`
- The signature of the withdrawal
- For validating that signature, a proof that `signature.anchorBlockHash` is in `archiveRoot`
- A membership proof for `exitSignerPublicKey` in the public data tree at `archiveRoot`

With that, an enclave can be convinced that the tx was executed faithfully, with the right required nullifiers, binding itself to the right `teeNotes` and `exitMessageHashes`, and that another registered enclave signed the operation, inside a given archive root.

The enclave signs an ECDSA digest over (domain = EXIT_FINALIZED), once per exit being finalized:

- `archiveRoot`
- A `withdrawalDigest` that uniquely names this (operation, exit) pair
- The L2-to-L1 message hash (which already folds in the per-exit randomness)

The user submits each signature to L1 in a separate `withdraw` call, carrying the matching randomness in the calldata so the portal can reconstruct the exact L2→L1 message hash the outbox holds. (The `withdrawalDigest` is also what the L1 portal uses as a replay key, independent of the outbox's own per-leaf consumption tracking.)

### L1 bridge verification

When processing a withdrawal, the L1 bridge performs four checks:

1. **Outbox check.** Verifies the L2→L1 message exists in the rollup's outbox. This is the rollup's own guarantee that the message was produced on L2.
2. **Enclave co-signature.** Reconstructs the signature preimage, recovers the signer via `ecrecover`, and verifies the signer is a registered enclave.
3. **Archive root.** Checks that the enclave signed over an archive root that has been proven. This inherently verifies the whole history of funds that led to this withdrawal: enclaves sign over block hashes, chaining with previous ones, finally landing on an archive root the rollup has proven.
4. **Replay protection.** Checks that `withdrawalDigest` has not been consumed before, then marks it as consumed. Without this, an attacker who could inject L2→L1 messages on a compromised L2 could spend them multiple times by reusing the same signature against duplicate outbox leaves.

All must pass. The bridge then transfers the withdrawal amount to the destination address.

## Forced Rollup Migration

As part of the design, we need a migration path for when a new rollup replaces an old one.

The migration model is still explicit: users exit from the old rollup and deposit into the new one. The problem is that the old rollup might no longer be producing blocks. In that case users cannot rely on sending a new L2 transaction to withdraw in the usual way.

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

Freeze itself is permissionless **once the registry has switched to a new canonical rollup**: anyone can call it. The owner can also force a freeze, used to handle emergencies (mint/transfer vulnerabilities discovered, etc.). Freeze is one-shot — there is no unfreeze.

There are then four recovery paths.

### `withdrawPendingMessage`

This is for withdrawals that were already initiated on L2 before the freeze, but were not yet claimed on L1.

In this case the user already has an L2-to-L1 withdrawal message. The L1 portal still consumes that message through the normal outbox, because the outbox already gives us the right replay protection for that message occurrence.

The extra frozen logic is only needed to make sure we are not accepting messages that appeared after the freeze boundary.

For messages in epochs before the frozen epoch, the outbox consume is enough.

For messages in the frozen epoch, the caller must also prove the same message against the frozen epoch's outbox hash. The check uses the same `leafIndex` for both paths. The sibling paths may differ because the live outbox state can continue changing after the freeze, but the path lengths must match. That gives us the same occurrence under the frozen boundary, while still letting `OUTBOX.consume` mark the message consumed in the usual way.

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

For epochs after the frozen epoch, we simply revert.

### `withdrawFrozenNotes` (escape door)

This is for users who never got to initiate an L2 withdrawal before the freeze. There is no existing outbox message. Instead, the user proves directly that they own spendable notes in the frozen archive.

The path uses both a Noir proof and a TEE signature, intentionally. They are belt-and-suspenders against each other: if a verifier bug ever let an invalid proof through, the TEE signature still demands the spend independently validates; if the TEE were compromised, the proof still independently demands the notes exist and their nullifiers are unspent in the frozen archive. The forced exit is the only path that uses the TEE for L1 binding without trusting the rollup or the outbox.

The Noir circuit takes fixed public inputs:

```
[chainId, rollupVersion, contractAddress, archiveRoot, amount, l1Recipient,
 nullifier_0, ..., nullifier_{FROZEN_NOTES_ESCAPE_DOOR_NULLIFIER_COUNT-1}]
```

The number of nullifier slots is fixed. Active nullifiers are placed first, padded slots are zero, and the L1 portal treats the zero-padded tail as inactive.

Inside the proof, the user must show that the supplied block header is the **tip** of the frozen archive — the last block appended before freeze. Any earlier block's nullifier tree is a strict subset of the tip's, so anchoring to an older block would let a prover treat a nullifier already inserted between that block and the tip as non-existent and double-spend. Per-note checks then run against the tip's note-hash and nullifier trees:

- The note existed in the tip's note hash tree
- It was not already nullified in the tip's nullifier tree
- Spending it produces the published nullifier
- The amounts of the active notes sum to `amount`
- The withdrawal is to `l1Recipient`
- A Grumpkin-Schnorr-Poseidon2 signature under the owner's master tagging public key (`tpk_m`, from the address preimage) authorizes the per-note message `poseidon2([unique_note_hash, l1Recipient], DOM_SEP__FORCED_EXIT_AUTH)`

Escaping a note therefore requires holding both `nhk_m` (to derive `nhk_app` and produce the published nullifier) and `tsk_m` (to satisfy the Schnorr check under `tpk_m`). The two master keys are independent fields of the address preimage, so a leak of either one alone is insufficient. Binding `l1Recipient` into the signed message also pins the destination: an observed signature can only be replayed against the recipient it was issued for.

Because the frozen archive itself cannot be updated, the L1 portal keeps an extra nullifier mapping for forced-exit-spent nullifiers. The effective nullifier set is therefore:

```
nullifiers proven non-member in frozen archive
                    ∪
nullifiers spent through withdrawFrozenNotes
```

Before verifying the proof, the portal checks and marks the provided nullifiers in this mapping. Duplicates within one call are caught naturally: the second occurrence sees the first one already marked and reverts. If the proof later fails, the whole transaction reverts and the marks are rolled back.

The TEE also signs this frozen-note withdrawal. The signed digest is intentionally simple: a domain-tagged SHA-256 over the public inputs of the Noir proof. We do not need to hash this into a field, because the digest is only used for ECDSA recovery on L1; the Noir verifier receives the public inputs directly.

Note that `withdrawFrozenNotes` does not nullify the note on the (now-frozen) L2. If the old rollup ever continues to operate, the L2 note technically remains spendable on L2; the bridge cannot block that without the L2 cooperating. But the L1 nullifier guarantees the L1 portal will not pay out twice.

### `withdrawFrozenMessage` (escape door)

This covers an asymmetric stuck-fund case: an L1 `deposit` happened, the L1→L2 message landed in the inbox tree, but the L2 `claim` was never executed before the portal froze. The funds are sitting in the portal's escrow and the corresponding L1→L2 message is in the inbox tree under the frozen archive, but its claim nullifier is _not_ in the L2 nullifier tree. `withdrawFrozenNotes` cannot help — that circuit proves an L2 _note_ exists and is unnullified, but a frozen message has no note to spend: the L2 contract never minted one. So there is a second escape-door circuit dedicated to this case.

Same belt-and-suspenders shape as `withdrawFrozenNotes`: a Noir proof and a TEE signature, each independently sufficient against the other being compromised.

The Noir circuit takes one deposit per proof, with public inputs:

```
[chainId, rollupVersion, l1Portal, archiveRoot, amount, l1Recipient, siloedNullifier]
```

`l1Portal` is a public input the L1 verifier pins to `address(this)`. The L2 token contract address is private and is implicitly bound by the L1→L2 membership check: only the portal sitting at `l1Portal`'s `deposit()` can produce inbox leaves under `l1Actor == l1Portal`, and it always sends with its own `$l2Bridge` as `l2Actor`.

Inside the proof, the user must show that:

- The supplied block header is the **tip** of the frozen archive — the last block appended before freeze. Any earlier block's nullifier tree is a strict subset of the tip's, so anchoring to an older block would let a prover treat a claim nullifier inserted between that block and the tip as non-existent and double-refund.
- Recomputing the deposit's stealth-recipient hash, content hash, and full L1→L2 message hash matches a leaf of the inbox tree at the supplied leaf index — this pins the prover to the exact `(l2Recipient, amount, sharedSecret)` the L1 portal sealed at deposit time; tampering with any of those flips the recomputed message hash and breaks the membership check
- The siloed nullifier the L2 contract _would_ emit if it ever ran `consume_l1_to_l2_message` for this message is NOT in the tip's nullifier tree. Once it appears (i.e. the deposit gets claimed on L2), this proof can no longer be minted.
- A Grumpkin-Schnorr-Poseidon2 signature under the `l2Recipient`'s master tagging public key (`tpk_m`, from its address preimage) authorizes the per-deposit digest `poseidon2([messageHash, l1Recipient], DOM_SEP__FROZEN_MESSAGE_AUTH)`. The circuit checks that the supplied `(publicKeys, partialAddress)` preimage hashes to `l2Recipient`, fixing which `tpk_m` is valid.

Refunding a frozen message therefore requires holding both the deposit transcript `(sharedSecret, l2Recipient, amount, messageLeafIndex)` *and* the `l2Recipient`'s master tagging secret key `tsk_m`. A leak of the transcript alone — e.g. via a third party who observed the L1 `deposit` event and guessed or stole the off-chain `sharedSecret` — is no longer sufficient. Binding `l1Recipient` into the signed digest also pins the destination: an observed signature can only be replayed against the L1 address it was issued for. The signing domain separator `DOM_SEP__FROZEN_MESSAGE_AUTH` is distinct from `DOM_SEP__FORCED_EXIT_AUTH` so a per-note signature minted for `withdrawFrozenNotes` cannot be replayed in this route.

The returned `siloedNullifier` is the value the portal records as spent. It joins the same per-nullifier replay map `withdrawFrozenNotes` and `withdrawUnprocessedMessage` use. Note nullifiers and L1→L2 claim nullifiers come from cryptographically disjoint poseidon domains, so a frozen-notes spend and a message-side spend can never write the same key. The two message-side paths *can* derive the same key — both silo `compute_l1_to_l2_message_nullifier(messageHash, CONSTANT_SECRET)` under the L2 bridge — and that is intentional: the shared key makes per-deposit replay protection a structural invariant of the storage map, independent of each circuit's boundary check. Even a soundness bug in either message-side circuit cannot mint a second refund for a deposit whose nullifier is already recorded.

### `withdrawUnprocessedMessage` (escape door)

This covers a third asymmetric stuck-fund case, separate from `withdrawFrozenMessage`: an L1 `deposit` happened and the L1→L2 message hit the L1 inbox, but the rollup never absorbed that inbox message into a proven L2 block before freezing. The funds sit in the portal's escrow; the message hash is at its global leaf index in the L1 inbox under a closed inbox checkpoint, but the corresponding leaf in the frozen archive's `l1_to_l2_message_tree` is empty — the rollup never grew its L2 message tree that far before freeze. `withdrawFrozenMessage` cannot help: its circuit requires *membership* in the frozen archive's L2 message tree. `withdrawFrozenNotes` cannot help: no L2 note exists.

Belt-and-suspenders shape with three independent layers: a Noir proof, a TEE signature, and an L1-side Merkle membership check against `INBOX.getRoot(checkpoint)` so the portal does not have to take the prover's word for the deposit existing. The Noir and TEE layers each verify the full validity story independently — including the user's master-tagging-key Schnorr signature described below — so a compromise of either layer alone is not sufficient to mint a refund.

The Noir circuit takes one deposit per proof, with public inputs:

```
[chainId, rollupVersion, l1Portal, archiveRoot, amount, l1Recipient,
 messageHash, messageLeafIndex, siloedNullifier]
```

`l1Portal` is the originating L1 portal. Only that portal can write inbox messages tagged with its own address, so binding `l1Portal` as a public input — which the L1 portal pins to `address(this)` when rebuilding the vector — ties the proof to a specific deposit flow. The L2 token contract is bound transitively via the message-hash recomputation: each L1 portal pairs 1-to-1 with one L2 contract by construction. The final slot, `siloedNullifier`, is the circuit's public output — the same value `consume_l1_to_l2_message` would emit if the message had ever been claimed on L2.

Inside the proof, the user must show that:

- The supplied block header is the **tip** of the frozen archive — the last block appended before freeze. The L2 message tree is append-only, so the tip's `next_available_leaf_index` is the maximum reachable under `archiveRoot`; an earlier anchor would carry a smaller boundary and let any deposit trivially clear the check below. The tip is established the same way `withdrawFrozenMessage` does it: a single sibling path serves both an inclusion proof of the header in `archiveRoot` and a zero-inclusion proof at the same index in `block_header.last_archive`.
- Recomputing the deposit's stealth-recipient hash, content hash, and full L1→L2 message hash from `(l1Portal, l2Recipient, amount, sharedSecret, messageLeafIndex)` matches the public-input `messageHash`. The L2 token contract is a private witness — the recomputation pins it against the on-chain message hash.
- `messageLeafIndex >= block.state.l1_to_l2_message_tree.next_available_leaf_index`. Combined with the tip anchor above, this proves the rollup's L2 message tree never reached this deposit's slot before freezing.
- A Grumpkin-Schnorr-Poseidon2 signature under the `l2Recipient`'s master tagging public key (`tpk_m`, from its address preimage) authorizes the per-deposit digest `poseidon2([messageHash, l1Recipient], DOM_SEP__UNPROCESSED_MESSAGE_AUTH)`. The circuit checks that the supplied `(publicKeys, partialAddress)` preimage hashes to `l2Recipient`, fixing which `tpk_m` is valid. The TEE replays the same address-preimage check and the same Schnorr verification before producing its own signature, so the two layers attest to the same authorization independently.

Refunding an unprocessed deposit therefore requires holding both the deposit transcript `(sharedSecret, l2Recipient, amount, messageLeafIndex)` *and* the `l2Recipient`'s master tagging secret key `tsk_m`. A leak of the transcript alone — e.g. via a third party who observed the L1 `deposit` event and guessed or stole the off-chain `sharedSecret` — is not sufficient. Binding `l1Recipient` into the signed digest also pins the destination: an observed signature can only be replayed against the L1 address it was issued for. The signing domain separator `DOM_SEP__UNPROCESSED_MESSAGE_AUTH` is distinct from both `DOM_SEP__FORCED_EXIT_AUTH` and `DOM_SEP__FROZEN_MESSAGE_AUTH` so a signature minted for one escape route cannot be replayed in another.

Independently, the L1 portal verifies the *same* `messageHash` is at `(messageLeafIndex mod SUBTREE_SIZE)` in `INBOX.getRoot(checkpointNumber)`, where `checkpointNumber = (messageLeafIndex / SUBTREE_SIZE) + INITIAL_CHECKPOINT_NUMBER`. The portal rejects in-progress checkpoints — only `checkpointNumber < INBOX.getInProgress()` is accepted, because the in-progress tree's root can still move as other senders submit messages.

Replay protection uses the siloed claim nullifier the circuit returns and the portal writes into the same `$isForcedExitNullifierSpent` map `withdrawFrozenMessage` writes to. The two message-side paths derive the nullifier from the same `(messageHash, CONSTANT_SECRET, l2Bridge)` triple, so a deposit's nullifier is identical regardless of which path mints the refund. That makes per-deposit replay protection a structural invariant of the storage map: each circuit's boundary check (frozen-message: leaf present at `messageLeafIndex`; unprocessed-message: `messageLeafIndex >= next_available_leaf_index`) selects which path applies, but even a soundness bug that lets both circuits accept the same deposit cannot mint a second refund.

### Why the four paths do not overlap unsafely

The four paths are separated by what was proven at freeze time. The leaf at the deposit's `messageLeafIndex` in the frozen archive's `l1_to_l2_message_tree` is either populated with `messageHash` (the rollup absorbed this deposit) or empty (it did not). Within those two cases, the claim nullifier's presence in the frozen archive's nullifier tree separates the remaining routes.

If a user already initiated an L2 withdrawal before the freeze, then the withdrawal transaction consumed their source notes on L2. Those nullifiers are part of the proven archive if the withdrawal is accepted by the frozen recovery path. The same notes cannot also be used through `withdrawFrozenNotes`, because the proof must show they were not already nullified in the frozen archive.

If the withdrawal happened after the frozen proven checkpoint, then it is outside the frozen archive boundary and should not be accepted by `withdrawPendingMessage`.

For an L1 deposit, the proven L2 message tree and nullifier tree separate the three L1-side recoveries from each other. If the deposit's message hash is not in the frozen L2 message tree at `messageLeafIndex`, only `withdrawUnprocessedMessage` applies — `withdrawFrozenMessage` requires that leaf to *be* the message hash, and `withdrawFrozenNotes` requires an L2 note that has never existed. If the message hash *is* in the frozen L2 message tree, then `withdrawUnprocessedMessage` cannot satisfy its boundary check; whether `withdrawFrozenMessage` or `withdrawFrozenNotes` applies then depends on the claim nullifier: present means the L2 contract minted a note (only `withdrawFrozenNotes` applies, against that note's nullifier), absent means it didn't (only `withdrawFrozenMessage` applies).

So the paths are separated by what was proven at freeze time:

- already-proven L2 withdrawal message → `withdrawPendingMessage`
- still-spendable frozen note → `withdrawFrozenNotes`
- unclaimed L1 deposit, message absorbed by L2 → `withdrawFrozenMessage`
- L1 deposit, message never absorbed by L2 → `withdrawUnprocessedMessage`

All four paths rely on the same frozen archive boundary, and normal withdrawals are disabled after freeze. This gives users a way out without requiring the old rollup to keep producing blocks.
