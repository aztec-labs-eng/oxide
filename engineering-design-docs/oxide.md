# Oxide v2: Stateless TEE Training Wheels Token Portal for Aztec

## Contents

- [Problem](#problem)
- [Assumptions](#assumptions)
- [Known limitations](#known-limitations)
- [Actors](#actors)
- [Core idea](#core-idea)
  - [The big caveat](#the-big-caveat)
- [Setup](#setup)
  - [L1](#l1)
  - [L2](#l2)
  - [Enclave](#enclave)
  - [Sealed RPC channel](#sealed-rpc-channel)
  - [TEE registration](#tee-registration)
  - [TEE signature verification on L1](#tee-signature-verification-on-l1)
- [Deposit](#deposit)
- [Transfer](#transfer)
  - [Signature domain separation](#signature-domain-separation)
- [Withdrawal](#withdrawal)
  - [Step 1: L2 withdrawal](#step-1-l2-withdrawal)
  - [Step 2: L1 co-signature](#step-2-l1-co-signature)
  - [L1 portal verification](#l1-portal-verification)
- [Forced Rollup Migration](#forced-rollup-migration)
  - [Recovering stuck funds](#recovering-stuck-funds)
  - [Reading the frozen chain](#reading-the-frozen-chain)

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

- The L1L2Msg tree: only writable from L1. A message has the leaf index that the Inbox returns when the message is sent.
- The public data tree: only writable from public functions
- The archive tree, including the tx effects stored in the block header leaves
- The nullifier tree, partially. Anybody can write any value they want, but the rules of the tree are enforced by the committee, so no duplicate nullifiers can appear in tx effects.

We also assume the AWS Nitro hardware platform and root-of-trust certificate behave as advertised, and that any one TEE is honest as long as its measured code (PCR0) matches the `TeeRegistry`'s PCR0. The enclave operator (the EC2 host) is untrusted.

## Known limitations

- The TEE validates a specific custom token contract logic only
- The token is purely private: no interactions with public state other than L1 deposits/withdrawals
- Authorization of transfers on the TEE side comes from knowledge of the NHK. If the L2 is compromised, traditional account-abstracted authorization no longer applies. Any balance owned by escrow contracts / key-compromised users relying entirely on account abstraction to authorize note transfers is immediately compromised.
- Notes are not autonomously composable; see [the big caveat](#the-big-caveat).

## Actors

| Actor                | Description                                                                                                                                                                                                      |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **User**             | Holds private notes on L2. Initiates deposits, transfers, and withdrawals.                                                                                                                                       |
| **Enclave**          | An AWS Nitro Enclave TEE that verifies operations and signs assertions. Stateless, processes one request at a time, retains nothing other than its signing keys. Anyone can run one.                             |
| **Enclave operator** | The EC2 host running an enclave. Untrusted: only sees ciphertext (and message sizes) on requests and a single plaintext "fetch attestation" RPC.                                                                 |
| **L1 Portal**        | Smart contract on Ethereum (`OxidePortal`) that escrows deposited funds, processes withdrawals, accepts signatures only from enclaves that its `TeeRegistry` registered, and exposes post-freeze recovery paths. |
| **Reward Pool**      | Smart contract on Ethereum pinned by the L1 Portal as the only caller allowed to drain accrued prover tips from the portal's escrow.                                                                             |
| **Oxide Token**      | L2 token contract. Integrated portal logic for simplicity.                                                                                                                                                       |
| **Refund circuits**  | Standalone Noir circuits + Honk verifiers on L1 — one per refund flow — that let users recover funds directly from a frozen archive without any L2 cooperation.                                                  |

## Core idea

The enclave enforces value conservation and prevents double spends in token operations. For each operation, it:

- Validates the inputs: each spent note carries a valid prior enclave signature, and each spent deposit corresponds to a real L1→L2 message
- Validates the outputs: the sum of amounts on newly created notes and withdrawals equals the sum of amounts on spent notes and spent deposits

The enclave is truly stateless. It doesn't communicate with the exterior, other than to receive user requests and answer them. It does not read state from L1 or L2. Due to those limitations, the enclave can't verify the validity by itself of spent notes or created notes. What it does, instead, is to include in the signature _validity conditions_ that downstream enclaves or, in the end, the L1 portal, need to verify.

The validity conditions the enclave signatures contain are:

- `anchorBlockHash`: the output we're signing over is only spendable if this anchor block hash is an ancestor to the current chain
- `requiredNullifiers`: the output is only spendable if it was created in a tx that included all these required nullifiers. Used for avoiding double spends cross-tx.
- `teeNotes`: the output is only spendable if it was created in a tx that bound itself to this set of notes. Used for avoiding double spends within one tx.
- `withdrawalMessageHashes`: the output is only spendable if it was created in a tx that bound itself to this set of withdrawals. Used for avoiding double spends within one tx.

(All of this will be more thoroughly described in sections below.)

The enclave uses `anchorBlockHash` to read data. For example, in order to validate the signature of previous enclaves over the notes being spent, it needs to be able to check that the public keys are in one of the parts of L2 state considered safe, like the L1→L2 message tree.

As a simple example, consider a token transfer, where you are spending one note A and creating a note B. The enclave you contact will produce a signature that validates that note B is valid if a given `anchorBlockHash` is on the current chain, if the nullifier for note A is emitted in the tx, and the tx binds itself to the new note B only.

The enclave will produce that signature for note B based on some validations on note A:

- A was produced in a TX included in the state of `anchorBlockHash`
- The requester presented a signature from another registered enclave (its `TeeRegistry` registration message is in the L1→L2 tree at `anchorBlockHash`)
- The TX that produced it fulfilled all requisites about its own `anchorBlockHash` (via membership proof), `requiredNullifiers`, `teeNotes` and `withdrawalMessageHashes` (by looking at the tx effects)

Note here that there are two `anchorBlockHash` at play. The one that note A was signed over, and the one note B will be signed over. The enclave checks that A's `anchorBlockHash` is an ancestor to B's `anchorBlockHash`, chaining the events.

With that setup, we check on spend that the note A, being spent, was created following the same value conservation rules, and we sign over the rules to spend the new note B that will be created.

Upon receiving notes, users need to check that they were created following the rules (`requiredNullifiers`, etc.), to be sure that they will be able to contact later an enclave to spend them. The note sync code performs the same checks the enclave performs on spend.

### The big caveat

Since all these validations occur "after the fact", **this token is not composable autonomously**. You can't, for example, create a contract that gives you a different token in exchange for oxide token, since you can be sending notes that don't carry the appropriate signatures, or that don't follow the rules. Transport-wise, notes and transfer events use the protocol's constrained-delivery sequence, so a recipient discovers them; note _validity_, however, remains unconstrained by the circuits and is checked after the fact at discovery, which is what blocks autonomous composability.

## Setup

### L1

Only the owner of the `PortalFactory` can deploy an `OxidePortal` through it, and the owner pairs each portal with its L2 token. The portal has no owner, and its parameters never change:

- The underlying token
- The L2 token
- A `Caps` configuration: a per-tx amount cap, a global bucket cap and a refill rate. The per-tx cap must equal the L2 token's `max_note_amount`, so the portal and the token accept the same amounts. For DAI it sits above the client-facing deposit limit: the SIPA swaps a USDC or USDT funding into DAI before it deposits, so the cap check sees the DAI amount, so the DAI amount exceeds the sent dollar amount when DAI trades below peg, and the headroom keeps those deposits clearing
- Aztec L2 deployment
- The `TeeRegistry` that its enclave signatures are checked against. A registry accepts one PCR0, so a new enclave image needs new portals
- Auto-generated Honk verifiers for the refund circuits, one per refund flow
- `DEPOSIT_AUTH`: the `DepositAuth` contract on Aztec whose deposit authorizations the portal accepts, or zero. A portal with a zero `DEPOSIT_AUTH` takes no authorized deposit. See [verified_deposits.md](./verified_deposits.md)

Enclave approval happens on-chain, in the `TeeRegistry`. Each registration verifies a Nitro attestation end-to-end against the AWS Nitro root CA via the on-chain `NitroValidator` and `CertManager`, and registers an enclave only if it runs the registry's PCR0. The PCR0 is a constructor argument, so the set of acceptable enclave images is final.

### L2

The `OxideToken` address commits to the hash of its immutables: the L1 portal, the TEE registry, the name, the symbol, the decimals, and the max note amount. The wallet stores the values in a capsule, and each token call and each note sync checks them against the hash in the token's instance. Public code cannot read the capsule, so only private and utility code can use the immutables.

The deploy publishes the token and sets its class-update delay to ~infinity in the same tx. Without the lock, a compromised kernel could forge `msg.sender` and upgrade the token. Anyone can call `lock_update_delay`, so a token published without the lock can be locked later.

Note sync checks a note's signer the way the enclave does: the signer's `TeeRegistry` registration message must be in the L1→L2 tree at the anchor block, at the leaf index in the note's `TEEMetadata`.

### Enclave

The enclave image does not know which portal it serves. There is one image, and so one PCR0 (basically a code hash), per enclave build. A release that does not change the enclave code keeps the previous image and its PCR0. Each sealed request names the portal link it wants signatures under.

A **portal link** is an L1 portal address, its L2 token address, and the `TeeRegistry` that both are bound to. It exists because the enclave holds no portal state, so each request must name the deployment it wants signatures for. A **portal domain** is a link plus the L1 chain id and the rollup version, both taken from the verified block header. It exists because signatures must not be valid across chains or rollup versions.

Each signature commits to the portal it was made for. A verifier never takes this binding from the request and rebuilds the digest from state it already trusts. A signature made for a different portal fails to verify.

Each enclave instance generates two keypairs once, at boot:

- a secp256k1 ECDSA keypair the enclave signs everything with — the per-note and per-withdrawal attestations the L2 token contract verifies inside the note handler, and the final L1 withdrawal / refund signatures the L1 portal recovers via ECDSA. Per-note signing uses Poseidon2 over the signed payload as the 32-byte ECDSA digest (cheap to recompute inside Noir); L1 finalisation signing uses SHA-256 over the finalisation preimage. The Noir verifier is a panic-free wrapper around the secp256k1 ECDSA blackbox, gated by an on-curve check at registration so the wrapper's preconditions hold.
- an MLKEM1024-P384 keypair used as the long-lived HPKE recipient key of the sealed RPC channel (see below). MLKEM1024-P384 combines the lattice KEM ML-KEM-1024 (FIPS 203) with P-384 ECDH, so a recorded request stays confidential while either of them holds, and a quantum computer cannot decrypt it later. The enclave generates the key and decapsulates through the runtime's native WebCrypto (OpenSSL) so timing-observable code paths stay out of the JS engine.

Both public keys are committed in the Nitro `user_data` field of the attestation as a single SHA-256 hash, so registration binds every key the enclave will ever use together. The commitment holds the SHA-256 hash of the 1665-byte encryption key, and `TeeRegistry` stores only that hash; a client checks the full key from the attestation against it. The enclave's L1 eth address is derivable from the secp256k1 pubkey via keccak and is therefore not separately bound.

#### Signature budget

Each enclave instance signs at most a fixed number of ECDSA signatures. This bounds the exposure of each key: a hypothetical key-extraction bug scales with the number of signatures a key produces. At boot the instance draws an effective limit — 1,000,000 minus a random amount of up to 10%, so tees that boot together do not exhaust together. All request workers share one counter. When the counter reaches the limit, the enclave process exits and the keys die with it.

### Sealed RPC channel

Because the enclave operator is untrusted, every client-to-enclave message is HPKE-sealed (RFC 9180 mode_base, MLKEM1024-P384 from draft-ietf-hpke-pq, HKDF-SHA384, AES-256-GCM) to the enclave's encryption public key. Clients encapsulate with `@noble/post-quantum`, which runs in every browser and handles only per-request ephemeral secrets. The operator-side proxy is a pure passthrough; it only ever sees ciphertext. The channel is one-shot — one sealed request, one sealed response — and its message cap is sized above the largest operation the protocol admits (64 spends, each carrying the blob fields of a creation block that fills a full checkpoint), so any legal operation fits in a single request.

Encryption hides content, not size. Sizes reveal the operation's note/withdrawal counts (public on L2 anyway - part of L2 TxEffect) plus two things that are not: which block created each spent note (requests embed the blob fields of that block and of the earlier blocks in its checkpoint), and how many nullifiers are note spends vs deposit spends.
The Aztec node used by the user upon l2 tx witness generation gets to know this info as well since user is obtaining witnesses of the notes etc.
Hence this is an information leak only if users run their own node but not their own enclave.

A request may carry its portal domain as plaintext.
This is done such that the enclave operator can decide whether he wants to serve a given ERC20 token.
The enclave code asserts that the plaintext domain matches the sealed portal domain.

There is exactly one RPC the enclave answers in plaintext: `getAttestation`, which returns the COSE-Sign1 Nitro attestation containing the two pubkeys and PCR0. A fresh attestation only proves that some PCR0 enclave generated a given set of keys, so the source of truth for whether the portal trusts a given signer is its `TeeRegistry`: only enclaves whose registration succeeded there count.

### TEE registration

Registration of a new enclave on L1 is a multi-step process driven by anyone (typically the operator). It happens in stages because verifying a full Nitro attestation on-chain in a single transaction does not fit under the EIP-7883 per-tx gas limit. The conceptual steps are:

1. The Nitro CA chain (root → cabundle intermediates → enclave leaf) is verified one cert at a time and cached
2. The COSE-Sign1 attestation body is hashed and verified against the cached leaf, also cached
3. `TeeRegistry.registerTee` checks that the attestation is recent, comes from the registry's PCR0, and commits to the given keys. It then registers the enclave under the L1 address of its signing key and sends an L1→L2 message that announces the new signer

The enclave's registration is finished only once its message is in the L1→L2 tree of a proven L2 block. Before that happens a signature from that enclave will not be accepted.

The enclave spends a note only if a registered enclave signed it. To check this, it finds the signer's registration message in the L1→L2 tree. The note's `TEEMetadata` tells it where that message is. The request tells the enclave which `TeeRegistry` to use, and the requester can lie about it. So the enclave includes the registry in what it signs, and the token and the portal reject a registry that is not their own.

### TEE signature verification on L1

Every L1-bound TEE signature is an ECDSA signature over a SHA-256 digest.
The portal rebuilds the digest preimage from its public inputs (always a 1-byte `domain` tag naming the flow and an `archiveRoot` where the flow is anchored to L2 state; the withdrawal and frozen-notes digests also include its `TeeRegistry`), recovers the signer's L1 eth address via `ecrecover`, and asserts that its `TeeRegistry` registered that address.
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
                                        │  registered on
                                        ▼
                                  TeeRegistry
```

This recipe applies uniformly to every L1 co-signature the portal checks: the per-withdrawal `WITHDRAWAL_FINALIZED` signature at normal withdrawal finalisation, and the per-flow refund signatures the portal checks alongside each refund circuit's Noir proof.
The per-flow diagrams later in this document show only how each flow rebuilds its digest preimage from its own public inputs.

### Deployment-env manifest

The earlier deployment pipeline publishes one JSON document per deployment env behind CloudFront: `<deployment-env>.v4.json`, `{ "schemaVersion": "4", "deployments": [Deployment, …] }`, one self-contained entry per deployment. Its URL is the SSM parameter `/oxide/<env>/shared/deployment-env-manifest-url`, declared by the infra bootstrap. The following rules describe that pipeline.

A `Deployment` is one portal and everything a consumer needs to use it: the on-chain tuple (portal, L2 token, broadcaster, the blessed SIPA implementations, the deposit and withdrawal subsidy contracts (each pays from its own reserve), operation executor, FPC funder, refund verifiers), the env handles it was built against (name registry, account metadata registry, name portal, SIPA factory, resolver, attestation contracts, account abstraction contracts, ENS), the two service endpoints, the ClaimFPC beneficiary pair, and provenance (`label`, `gitSha`, `rollupVersion`, `chainId`, `deployedAt`, `updatedAt`).

The rules:

- `portal` is the identity and the key of the list. It is unique and compared lowercase. `label` is the name of the deployment: the SSM scope `/oxide/<env>/versions/<label>/*`, the enclave fleet and its DNS name. Each label names one portal per token.
- A publish is an upsert by deployment. A republish can add a portal and can change every other field. A portal that moves or leaves is a new deployment under a new label, because its users must migrate. `deployedAt` is the first publish of the deployment and never changes.
- Chain handles are frozen in the entry. A registry, ENS or factory redeploy in the env layer does not rewrite an old entry. A consumer pinned to an old entry keeps the old handles until it changes its pin.
- Membership means supported. An entry is a valid consumer pin, a migration source and a relayer watch target. Retirement removes the entry. The deploy does not retire a label, so an operator removes the entry by hand.
- The document has one shape. A reader rejects any other `schemaVersion`. A breaking change to the entry is a new document `schemaVersion` and a republish of every env.

The desired-state deploy is the only writer. Its publish phase composes each managed label's entry from the deployment spec and the resolved graph, and upserts it.

Consumers pin one entry by portal and derive the rest: the wallet pins `oxide.portal` and lists migration sources as the other entries with the same `rollupVersion`; the relayer pins `--portal` and watches L1 operations on the other same-rollup entries that declare `withdrawalProtocol: "l1-operation"`; the L1 observer reads every entry.

The current pipeline publishes schema 5 bridge history at `v<major>/<environment>/bridges/releases.json`. Each deployment lists its bridges. The file also keeps, as history, the bridge views of the app deployments from before the repository split. A new bridge deployment gets the next version label after them. zk.money publishes the app history (`apps/releases.json`) and the environment's `releases.json`. Oxide does not change these files.

The contract deployment root uses one persistent Etherplan workspace per environment by default. When the environment profile enables `splitDeploymentWorkspaces`, each deployment ID selects its own workspace. Use separate unit IDs for each deployment workspace. Each workspace has one current managed set of units. Retained units keep their deployment evidence, and new unit IDs can replace the contracts of their roles. Earlier public releases remain available for withdrawals and refunds.

Owner configuration writes belong to the same reviewed contract plan. The plan checks their allowed previous values and desired results, and recovery continues their recorded transactions. An interrupted apply must finish before another plan can apply in the same workspace. Deploy Oxide runs one deployment at a time per environment because deployments share signing accounts.

## Deposit

To deposit, a user first computes a `recipientCommitment` offchain as:

$$
\texttt{recipientCommitment} = \mathcal{H}_{\texttt{DOMAIN}}(\texttt{sharedSecretSalt}, \texttt{recipient})
$$

> **Note — `sharedSecretSalt` derivation is out of core scope.** Oxide only requires that `sharedSecretSalt` be a high-entropy salt the depositor and recipient both know; how it is produced is left to the depositing application. zk.money derives it as an ECDH shared secret between the resolver and recipient via a stealth-address scheme — periphery infrastructure layered on top of the portal, not part of the core protocol.

The `recipientCommitment` and `amount` are then passed as arguments to the deposit function of Oxide's L1 portal contract. The contract checks `amount` is not zero and is within initial limits, transfers `amount` to itself, and deposits the full `amount` to Aztec using the standard flow (calling `Inbox` contract). The L2-credited amount is `amount`, and it is what the deposit message and `Deposit` event carry and what `deposit` returns.

The portal records each deposit message as `$depositMessageIndex[messageHash] = index + 1`, where `index` is the leaf index that the Inbox returns. The [Unprocessed Deposit Refund](#1-unprocessed-deposit-refund) reads this record.

A depositor that holds an authorization from Aztec can make an authorized deposit. It calls `authorizeDeposit` and then `deposit` in the same transaction. The portal then checks the amount against the cap of the authorization, not against the per-tx cap and the bucket. It sends the amount in parts of at most the per-tx cap, with one deposit message and one record for each part. A deposit with no authorization in its transaction uses the per-tx cap and the bucket. See [verified_deposits.md](./verified_deposits.md).

Then the network makes the message available in the network state and then when the user wants to spend the deposit the user provides to the TEE:

- An anchor block hash where the deposit message is present
- The `sharedSecretSalt`, the `recipient`, and the `amount`
- A membership proof for the L1L2 message into the L1L2Message tree root of the anchor block hash
- The recipient's address preimage and master nullifier hiding key (used to compute the deposit message nullifier)

The TEE recomputes `recipientHash` and the message content hash, validates inclusion via the merkle proof, and derives the message's nullifier. It adds that nullifier to `requiredNullifiers` (preventing double-spend) and the deposited amount to a local `amountDeposited` accumulator.
Then the sum of created notes and withdrawals must equal the sum of spent notes and consumed deposits.
See the next section for how the TEE signs over the resulting notes.

## Transfer

The user wishes to transfer some notes. In order to do that, the user needs to spend previously produced and signed notes, and produce new ones. To know what will happen before asking the TEE, the user **simulates** the operation first: the contract reports off-chain effects detailing which notes were nullified and which were created.

Each token call that transfers or withdraws creates one change note for the sender, also when the change is 0 and when the call makes several withdrawals. Thus an exact spend creates the same number of notes as all other spends, and an observer cannot use the note count to find it. A 0 change note is not delivered: a random log that an observer cannot tell from a note message takes the place of its message, and no account discovers it. A 0 note adds nothing to a spend, so delivering it would only add to the notes that a wallet keeps and syncs.

With the knowledge of what will happen, the user chooses an `anchorBlockHash` and contacts an L2 node to collect the data the enclave will need for validating the operation. The per-note data to collect in order to spend is:

- A witness that the creation tx's effects were published in the blobs of a block preceding the anchor block or exactly in the anchor block
- The preimage of the spender's account address
- The spender's NHK
- The note preimage including the signature
- A membership proof of the spent note's signing block hash → current `anchorBlockHash`
- A membership proof of the note signer's `TeeRegistry` registration message → `l1ToL2MessageTreeRoot` → current `anchorBlockHash`

With that information, the enclave can validate the spend, by checking:

- The owner address matches the address preimage passed in
- The NHK is the NHK of the address preimage passed in
- The tx effects ancestor proof is valid (the spent note's creation tx happened in the past of `anchorBlockHash`)
- The effects of the creation tx follow the rules
  - The siloed note hash that was signed produces exactly one unique note hash in the effects following protocol uniquefying rules
  - All logs prefixed by the known selector for `teeNotes` are collected, and their union contains the siloed note hash being spent
  - All logs prefixed by the known selector for `requiredNullifiers` are collected, and their union covers nullifiers all emitted in the tx
  - All logs prefixed by the known selector for `withdrawalMessageHashes` are collected, and every hash in their union is an L2→L1 message emitted in the tx
  - Exactly one log prefixed by the known selector for `teeMetadata` carries the signer's public key and the `anchorBlockHash` it signed against
- The `teeMetadata.anchorBlockHash` of the note being spent is an ancestor of the current `anchorBlockHash`
- The spend signature is valid
- The public key of the signer is registered on the request's `TeeRegistry` (its registration message is in the L1→L2 tree at the operation's `anchorBlockHash`)

The check that `withdrawalMessageHashes` entries also appear as L2→L1 messages in the creation tx is important because the outbox tree inherits trust from the rollup circuits; if a circuit bug let someone fake an L2→L1 message, the TEE would still demand we have independently observed every withdrawal it has previously attested.

The enclave then performs the following flow:

- For each spend: validate as above, compute the nullifier and add it to a local set of `requiredNullifiers`, add the amount to `amountSpent`
- For each new note created: compute `amountCreated` and its `siloedNoteHash`
- Check `amountCreated == amountSpent` (extended to `amountCreated + amountWithdrawn == amountSpent + amountDeposited` once deposits/withdrawals are in the picture)
- Compute the siloed note hashes of new notes. For simplicity, `teeNotes` = `siloedNoteHashes`. If multiple TEE-signed token contracts shared a tx, `teeNotes` would be the union.
- For each new note, sign over (domain = NOTE):
  - `anchorBlockHash`
  - `tokenAddress`
  - `l1Portal`
  - `teeRegistry`
  - `siloedNoteHash`
  - `requiredNullifiers`
  - `teeNotes`
  - `withdrawalMessageHashes`

The TEE returns `signatures`, `requiredNullifiers`, `teeNotes`, `withdrawalMessageHashes`, and its own `publicKey`.

The user attaches:

- For every created note, a signature by an enclave (embedded in the delivered note)
- Shared by all created notes: the **DA components** — `requiredNullifiers`, `teeNotes`, `withdrawalMessageHashes`, and `teeMetadata = (publicKey, anchorBlockHash, registrationLeafIndex)`, where `registrationLeafIndex` locates the signer's `TeeRegistry` registration message. These are the per-tx commitments that future enclaves need when validating spends of the notes created here, so they must be available to anyone, hence unencrypted. We call them DA (data-availability) components because they are made publicly available alongside the tx.

The user puts capsules in for the per-note signatures so the contract can include them in the delivered note. The user also creates a multicall that emits the DA components as unencrypted private logs at the end of the tx.

The same contract code runs in both passes, and a strict-mode flag — supplied as a capsule — tells it which pass it is in. The simulation runs with strict mode off: the TEE has not signed anything yet, so the contract substitutes zeros wherever a signature capsule is missing, and the pass serves only to collect the off-chain effects.
Witness generation for the real transaction runs with strict mode on: a missing signature capsule aborts execution, so a broken signing flow fails loudly instead of producing a transaction whose notes carry zeroed signatures and would only be rejected later, when a recipient syncs them or an enclave is asked to co-sign their spend.

In order for the second (real) submission to produce the same siloed note hashes as the simulation, the contract uses as a source of note randomness a per-submission seed capsule hashed together with a monotonic note index. As long as we only add operations at the **end** of the call list in the second pass, the randomness sequence is bit-identical to the simulation, and the TEE-signed siloed note hashes slot in without reconciliation.

Proving executes the contract again, so it can select other inputs than the simulation, for example when the wallet records a new deposit between the two passes. The enclave signed the nullifiers and the notes of the simulation. If the proven tx does not publish each required nullifier, or does not create each signed note exactly once, the tx consumes its inputs, but the recipients reject its notes. A client that proves the tx before it sends it can compare the proven tx with the signed `requiredNullifiers` and `teeNotes` (`assertProvenTxCarriesSignOutput` in `@oxide/oxide-client`) and not send a tx that fails the check. The zk.money wallet does this. `submit` in `@oxide/oxide-client` proves and sends in one step, so it does not do this check.

The user sends the tx. The recipient, on receiving the notes, runs sync code that performs the same checks the enclave would do on spend, to know that the notes are spendable and not bogus unsigned ones.

### Signature domain separation

A single per-note signature commits to the operation shape (`requiredNullifiers`, `teeNotes`, `withdrawalMessageHashes`) shared by every other signature in the same operation. Swap any of those arrays and every signature is invalid. A 1-byte `domain` field distinguishes note signatures (`NOTE = 0`) from withdrawal signatures (`WITHDRAWAL = 1`), so an attacker cannot replay a note signature as a withdrawal signature or vice versa, and the `tokenAddress` and `l1Portal` slots prevent replay across deployments and portals.

## Withdrawal

Withdrawals are a two-step process. The first step is the withdrawal initiation on L2: the enclave creates signatures similar to a transfer covering the withdrawals and the change note. The L2 transaction of this step is the initiation transaction. The second step is the finalization on L1: after the initiation transaction is included, the enclave produces an L1 co-signature that the portal requires to release funds.

The relayer also watches L1 operations, including withdrawals, for other manifest deployments on the same rollup version that declare `withdrawalProtocol: "l1-operation"`. Historical entries with a missing or different protocol are ignored. The relayer reads only the pinned entry and these historical entries. It logs a warning for a historical entry that it cannot read and does not watch that entry. Each deployment has its own worker and persistent state. The portal address identifies a deployment; labels do not determine compatibility. The relayer refreshes the manifest every 5 minutes in L1-operation mode and uses each deployment's own contracts and enclave. Epoch-proof and FPC-funding services stay with the pinned deployment.

The co-signature binds a specific archive root, which the portal derives from a caller-named checkpoint on the rollup's chain; that checkpoint must be proven and its archive must cover the initiation transaction. The withdrawal's backing rests on the message's membership in the proven outbox.

### Step 1: L2 withdrawal

This L2 withdrawal is similar to transfers; in fact, it shares the same signing entry point. When asked to sign a withdrawal, the enclave receives a set of input notes, optionally a change output note, and the withdrawal details — for each withdrawal, `(executor, userPayloadHash, amount, proverTip)`. The `executor` is the L1 contract the portal hands the funds to, and `userPayloadHash` commits to the payload it runs. See [withdraw_and_execute.md](./withdraw_and_execute.md). An operation may emit up to one L2→L1 message per protocol-allowed slot.

One token call can make several withdrawals to the same executor and payload under one authorization of the owner. The call spends the total once and sends one message for each amount. For the enclave and the portal, each of them is an ordinary withdrawal: it has its own message hash, signature and finalization, and its amount must be at or below the maximum note amount. The total has no limit.

For each input note, the enclave performs **the same verification as transfers**.

The enclave checks value conservation: `sum(input amounts) == change amount + sum(withdrawal amounts)`. `proverTip` is a user-funded amount the L1 portal deducts from `amount` at finalization to pay the prover; it lives inside `amount`, so value conservation is checked against the gross figure. The portal does not read the relayer's fee: that fee lives in the user payload, and the executor pays it.

For each withdrawal, the L2 contract folds a per-withdrawal `randomness` field into the withdraw content hash, alongside `(executor, userPayloadHash, amount, proverTip)`. The value is prover-chosen and unconstrained by the circuit — the protocol only requires that two withdrawals in the same tx sharing the other four fields carry different `randomness`, so that each gets its own L2→L1 message hash and the L1 portal can release every payout. A prover who picks colliding `randomness` for two such withdrawals loses one of the payouts. The enclave receives `(executor, userPayloadHash, amount, proverTip, randomness)` per withdrawal, computes the message hash, and adds it to `withdrawalMessageHashes`. Change notes' siloed note hashes go in `teeNotes`.

It then produces one standard NOTE-domain signature per change note, and one WITHDRAWAL-domain signature per withdrawal, each of which includes:

- `anchorBlockHash`
- `tokenAddress`
- `l1Portal`
- `teeRegistry`
- `messageHash`
- `requiredNullifiers`
- `teeNotes`
- `withdrawalMessageHashes`

Per-withdrawal signatures share the operation-binding tail (`requiredNullifiers`, `teeNotes`, `withdrawalMessageHashes`); only `messageHash` differs, so the operation is atomically bound to its full withdrawal set.

The user submits the L2 transaction the same way as a transfer, publishing `requiredNullifiers`, `teeNotes`, and `withdrawalMessageHashes` as DA components.

### Step 2: L1 co-signature

After the transaction is included, the user collects data from an L2 node to convince an enclave that the L2 operation was performed faithfully. They pick a recent `archiveRoot` and collect:

- An ancestor tx-effects proof relative to `archiveRoot`
- The L2-to-L1 message hash of the withdrawal to finalize
- The signature of the withdrawal
- For validating that signature, a proof that `signature.anchorBlockHash` is in `archiveRoot`
- A proof that the `TeeRegistry` registration message of the withdrawal signer is in the L1→L2 tree of the initiation tx's block

With that, an enclave can be convinced that the tx was executed faithfully, with the right required nullifiers, binding itself to the right `teeNotes` and `withdrawalMessageHashes`, and that another registered enclave signed the operation, inside a given archive root.

The enclave signs an ECDSA digest over (domain = WITHDRAWAL_FINALIZED), once per withdrawal being finalized:

- The `TeeRegistry` it checked the signer against
- `archiveRoot`
- A `withdrawalId` that uniquely names this (operation, withdrawal) pair
- The L2-to-L1 message hash (which already folds in the per-withdrawal randomness)

The user submits each signature to L1 in a separate `withdraw` call, carrying the matching `(executor, userPayloadHash, amount, proverTip, randomness)` in the calldata so the portal can reconstruct the exact L2→L1 message hash the outbox holds. The call also carries the user payload itself, which the portal hashes and checks against `userPayloadHash`, and a relayer payload the submitter chooses. (The `withdrawalId` is also what the L1 portal uses as a replay key, independent of the outbox's own per-leaf consumption tracking.)

### L1 portal verification

When processing a withdrawal, the L1 portal performs four checks:

1. **Outbox check.** Verifies the L2→L1 message exists in the rollup's outbox. This is the rollup's own guarantee that the message was produced on L2.
2. **Enclave co-signature.** Verified using the recipe in [TEE signature verification on L1](#tee-signature-verification-on-l1), with `WITHDRAWAL_FINALIZED` as the `domain` tag.
3. **Archive root.** The portal re-derives the archive root from the caller-named checkpoint, which must be proven, so callers cannot name an unrecorded or unproven root. Enclaves sign over block hashes chaining to prior ones, so the anchor inherently ties the withdrawal to the whole history of funds that led to it. The withdrawal's backing comes from the outbox check above.
4. **Replay protection.** Checks that `withdrawalId` has not been consumed before, then marks it as consumed. Without this, an attacker who could inject L2→L1 messages on a compromised L2 could spend them multiple times by reusing the same signature against duplicate outbox leaves.

All must pass. The portal then transfers `amount - proverTip` to the `executor` and calls it with both payloads. The `proverTip` stays in the portal's escrow for the prover whose proof first made the message consumable.

The portal pays no recipient, relayer tip or withdrawal fee itself. The executor pays them from the amount it receives. For the payload layouts of the plain and stablecoin withdrawal executors, see [withdraw_and_execute.md](./withdraw_and_execute.md). For the withdrawal fee, see [fpc_funding.md](./fpc_funding.md#withdrawal-fee).

## Forced Rollup Migration

As part of the design, we need a migration path for when a new rollup replaces an old one.

The migration model is still explicit: users withdraw from the old rollup and deposit into the new one. The problem is that the old rollup might no longer be producing blocks. In that case users cannot rely on sending a new L2 transaction to withdraw in the usual way.

We decided not to solve this by keeping the old rollup alive with a committee. Instead, once the old rollup is no longer the one we want users to rely on, the L1 portal can be frozen and users can withdraw from L1 using data proven against the old rollup's last proven state.

The important rule is:

> Only proven data can be trusted to not be pruned.

So when the portal freezes, it snapshots the old rollup's last proven checkpoint. It stores:

- the last proven checkpoint number
- the epoch containing that checkpoint (the "freeze epoch")
- the archive root at that checkpoint
- the freeze checkpoint count — how many of the freeze epoch's checkpoints were covered by proofs at freeze time

The archive root and these numbers are the only pinned state. This frozen archive becomes the trust anchor for recovery.

After the portal is frozen, `deposit` is closed. Withdrawals from any checkpoint up to and including the freeze checkpoint are finalized through the ordinary `withdraw` flow — the L2 already processed them, so they need no recovery circuit. Withdrawals that postdate the freeze are rejected, since their state was never covered by the frozen archive. The other recovery flows below (unprocessed deposits, frozen deposits, frozen notes) handle funds the L2 never turned into a consumable withdrawal message.

Freezing is permissionless **once the registry has switched to a new canonical rollup**: anyone can call it. Freeze is one-shot — there is no unfreeze.

### Recovering stuck funds

There are three refund paths for the stuck funds, shown in the following graphic. The graphic's fourth flow, a freeze-epoch withdrawal, is finalized through the ordinary `withdraw` flow described above rather than a refund circuit.

![Flows of funds](./flows_of_funds.svg)

#### Migration signature

Every refund requires the owner's **migration signature** on top of the proof of stuck funds. It signs `refundCommitment = H(executor, userPayloadHash)`, so one signature covers every refund of the owner to that executor and payload. The relayer cannot redirect the funds.

> **Note:** The signature is not bound to one refund. Any refund circuit accepts it for any funds of the owner.

The record update of the migration is a separate signature, which zk.money's account contracts check.

The owner's L2 account address selects the signing mode:

- **Passkey mode.** The address preimage commits to a passkey set through `immutablesHash`. A passkey of the set signs `refundCommitment` with a WebAuthn assertion.
- **Fallback-key mode.** The address preimage has `immutablesHash = 0`. The master fallback key `fbsk_m` signs `refundCommitment` with Grumpkin-Schnorr. Escrows and other non-account contracts use this mode.

Each refund circuit and the TEE verify the signature against the address of the owner of the funds.

```text
                          owner
                            ║
                            ║  H(publicKeys, partialAddress)
                  ┌─────────╨─────────┐
                  ▼                   ▼
              publicKeys        partialAddress
                  ║                   ║
                  ║                   ║  H(contractClassId, H(salt, initHash,
                  ║                   ║    deployer, immutablesHash))
                  ▼                   ▼
              fbpkMHash         immutablesHash
                  ║                   ║
                  ║  H(fbpk_m)        ║  H_set(slots), with H(passkey) in a slot
                  ▼                   ▼
               fbpk_m              passkey
                  │                   │
                  │ Grumpkin-Schnorr  │ WebAuthn assertion
                  └─────────┬─────────┘
                            ▼
           refundCommitment = H(executor°, userPayloadHash°)
```

#### 1. Unprocessed Deposit Refund

This is for deposits whose L1→L2 message was posted to the inbox but never absorbed into an L2 block before the freeze.
The message has no L2 record, and the normal or the frozen deposit (see next section) flow can never run.

This refund flow must ensure that the message exists, that it was never absorbed, and that the L2 recipient — the only party who can prove ownership — has authorized this refund. Three checks combine to do that:

1. **Deposit record.** The portal requires `$depositMessageIndex[messageHash] == messageLeafIndex + 1`. Only `deposit()` writes this record. Thus the message is a deposit that this portal sent at index `messageLeafIndex`. The portal checks this on L1, because the message is not in the frozen archive.

2. **Non-absorption.** The circuit and the TEE verify that provided block header is the right-most block header in the frozen archive and then assert that the message's leaf index sits at or beyond the `next_available_leaf_index` of that header's L1→L2 message tree:

   ```
   messageLeafIndex >= blockHeader.l1ToL2MessageTree.nextAvailableLeafIndex
   ```

   Any message at or beyond that index had not yet been pulled into L2 at freeze time.

3. **Recipient's migration signature.** See [Migration signature](#migration-signature).

Once the portal verifies the Noir proof and the TEE signature (both over the same public inputs, the latter using the recipe in [TEE signature verification on L1](#tee-signature-verification-on-l1)) it transfers `amount` to `executor` and calls it with the user payload.

The unprocessed-deposit and frozen-deposit refund paths share a single spent-nullifier set indexed by the per-deposit siloed nullifier — the same nullifier an L2 spend would have emitted.
This acts as a defense-in-depth secondary check preventing double spend across the 2 paths.

##### Visualization of derivation up to the "root of trust"

Every piece of input data the circuit, TEE, and portal consume anchors back to one of two roots: the portal's deposit record for the message, and `frozenArchiveRoot`:

```text
   ╔════════════════════════════════════════════════╗
   ║  Public inputs  (pinned by L1 portal):         ║
   ║    frozenArchiveRoot, l1Portal, amount,        ║
   ║    executor, userPayloadHash, chainId,         ║
   ║    rollupVersion, messageHash,                 ║
   ║    messageLeafIndex                            ║
   ║                                                ║
   ║  Checked by the L1 portal only:  depositRecord ║
   ║                                                ║
   ║  Public output:  siloedNullifier               ║
   ╚════════════════════════════════════════════════╝

      ┌───────────────┐         ╔═════════════════════╗
      │ depositRecord │         ║  frozenArchiveRoot  ║
      └───────┬───────┘         ╚══════════╤══════════╝
              │ record[messageHash°]       │ archive sibling path
              │ == messageLeafIndex° + 1   ▼
              │                       blockHeader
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
        messageHash° ─────────────────► ╔═════════════════╗
              ║                         ║ siloedNullifier ║
              ║                         ╚═════════════════╝
              ║                           silo(l2Token, H(messageHash°, NHK_app))
              ║
              ║  H(contentHash, recipientCommitment,
              ║    l1Portal°, chainId°, l2Token,
              ║    rollupVersion°, messageLeafIndex°)
              ▼
      recipientCommitment
              ║
              ║  H_secret(sharedSecretSalt, recipient)
              ▼
           recipient ──► migration signature
              ║          over (executor°, userPayloadHash°)
              ║
              ║  H(publicKeys, partialAddress)
              ▼
          publicKeys
              ║
              ▼
          npkMHash
              ▲
              ║  H(derive(NHK))
             NHK
```

> _Public inputs appear in the diagram either inside a double-line box (`╔═╗`) when they enter at a single point, or inline with a `°` suffix when they participate in multiple derivations. `depositRecord` is in a single-line box because it is not a public input: only the L1 portal checks it._

The two chains descend from different roots. The left chain proves that the portal sent the message at `messageLeafIndex` through `deposit`. The L1 portal checks the left chain in Solidity; the circuit and the TEE only take `messageHash` as a public input.
The right chain proves non-absorption.
The `NHK` branch ties the L2 `recipient` opened from the message preimage to the key that computes the nullifier. The migration signature branch is in [Migration signature](#migration-signature).

#### 2. Frozen Deposits Refund

This is for deposits whose L1→L2 message was absorbed into the L2 state before the freeze, but which was never spent.
The message sits in the frozen archive's L1→L2 message tree, and the user can no longer consume it on L2.

This refund flow must ensure that each message is in the frozen archive, that no L2 spend ever consumed it, that the deposit amounts sum to the refund the portal will release, and that the L2 recipient — the only party who can prove ownership — has authorized this refund.

A Noir circuit and the TEE perform these 4 checks:

1. **Message inclusion.** For each deposit, the circuit recomputes the L1→L2 message hash from `(sharedSecretSalt, recipient, amount, l1Portal, chainId, l2Token, rollupVersion, messageLeafIndex)` and proves it sits at `messageLeafIndex` in the L1→L2 message tree of the frozen tip block header.

2. **Non-spend.** The circuit derives the per-deposit siloed nullifier that an L2 spend would emit and proves it is absent from the frozen tip's nullifier tree.
   If the deposit had been spent on L2 before the freeze, that nullifier would exist and the proof would fail.

3. **Value conservation.** A single proof can refund several deposits at once.
   The circuit and the TEE each sum the amounts of the verified deposits and assert the result equals the `amount` public input the portal releases.

4. **Recipient's migration signature.** See [Migration signature](#migration-signature).

These rules apply to the deposits of one refund:

- Every deposit of one refund has the same L2 recipient, because the recipient, its `publicKeys` and its `NHK` are one circuit input each for the whole proof.
- The portal applies its per-tx cap to the sum of the deposit amounts, not to each deposit.
- One refund links its deposits on L1, because it pays them in one transaction and an observer can match the public sum to the deposits, so deposits from different L1 senders belong in separate refunds.

The portal pins both `l1Portal` and `frozenArchiveRoot` as public inputs from its own storage rather than trusting the prover for them.
Pinning `l1Portal` to `address(this)` is what closes the cross-portal drain attack: without it, anyone could deploy a contract that pushes a deposit-shaped leaf into the inbox under their own L1 actor, then submit the resulting proof against a victim portal whose escrow they want to drain.

Once the portal verifies the Noir proof and the TEE signature (the latter using the recipe in [TEE signature verification on L1](#tee-signature-verification-on-l1)) it transfers `amount` to `executor` and calls it with the user payload.

The portal records each consumed per-deposit nullifier, so the same deposit cannot be refunded twice.
The frozen-deposit and unprocessed-deposit refund paths share a single spent-nullifier set indexed by the per-deposit siloed nullifier — the same nullifier an L2 spend would have emitted.
This acts as a defense-in-depth secondary check preventing double spend across the 2 paths.

##### Visualization of derivation up to the "root of trust"

Every piece of input data the circuit and TEE consumes anchors back to `frozenArchiveRoot`:

```text
   ╔════════════════════════════════════════════════╗
   ║  Public inputs  (pinned by L1 portal):         ║
   ║    frozenArchiveRoot, l1Portal, amount,        ║
   ║    executor, userPayloadHash, chainId,         ║
   ║    rollupVersion                               ║
   ║                                                ║
   ║  Public output:  siloedNullifier[i]            ║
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
         messageLeafIndex)      │
                  │             ▼
                  ▼        ╔═════════════════╗
            messageHash    ║ siloedNullifier ║
                  ║        ╚═════════════════╝
                  ║          silo(l2Token, H(messageHash, NHK_app))
                  ║
                  ║  H(contentHash, recipientCommitment,
                  ║    l1Portal°, chainId°, l2Token,
                  ║    rollupVersion°, messageLeafIndex)
                  ▼
          recipientCommitment
                  ║
                  ║  H(sharedSecretSalt, recipient)
                  ▼
               recipient ──► migration signature
                  ║          over (executor°, userPayloadHash°)
                  ║
                  ║  H(publicKeys, partialAddress)
                  ▼
              publicKeys
                  ║
                  ▼
              npkMHash
                  ▲
                  ║  H(derive(NHK))
                 NHK
```

> _Public inputs appear in the diagram either inside a double-line box (`╔═╗`) when they enter at a single point, or inline with a `°` suffix when they participate in multiple derivations._

The two parallel chains (left: the message sits in the L1→L2 message tree at `messageLeafIndex`; right: its derived nullifier is absent from the nullifier tree) repeat for each deposit of the refund. The `NHK` and migration signature branches are the same as in the unprocessed deposit refund.

#### 3. Frozen Notes Refund

This is for notes that were created on L2 before the freeze and never spent.
The rollup is frozen so the owner can no longer submit an L2 withdrawal, but the note's siloed hash sits in the frozen archive and its nullifier does not.

This refund flow must ensure that each note was created following the rules an enclave enforces on spend, that none have already been nullified, that their amounts sum to the refund the portal will release, and that the note owner has authorized this refund.
A Noir circuit and the TEE together perform these four checks (both are anchored to the frozen archive tip):

1. **Valid creation.** The TEE runs the same per-input-note verification it does on transfers and withdrawals: the siloed note hash appears in the tx effects of an ancestor of the frozen tip, the creation tx committed to its `requiredNullifiers`, `teeNotes`, and `withdrawalMessageHashes`, an enclave signed the note against an `anchorBlockHash` ancestor of the frozen tip, and that signer's `TeeRegistry` registration message is in the L1→L2 tree at the frozen tip.
   The circuit proves the note's unique hash sits in the frozen tip's note hash tree.

2. **Non-spend.** The circuit and the TEE each derive every note's nullifier and prove it is absent from the frozen tip's nullifier tree.

3. **Value conservation.** A single proof can refund several notes at once.
   The circuit and the TEE each sum the verified notes' amounts and assert the result equals the `amount` public input the portal releases.
   Recomputing it on both sides prevents a prover from inflating the payout beyond the face value of the notes actually checked.

4. **Owner's migration signature.** A proof refunds the notes of one owner. The owner, the owner's `publicKeys` and the owner's `NHK` are one circuit input each for the whole proof. See [Migration signature](#migration-signature).

The portal pins both `l1Portal` and `frozenArchiveRoot` as public inputs from its own storage rather than trusting the prover, closing the same cross-portal drain attack described in the frozen deposit refund path.

Once the portal verifies the Noir proof and the TEE signature (the latter using the recipe in [TEE signature verification on L1](#tee-signature-verification-on-l1)) it transfers `amount` to `executor` and calls it with the user payload.
The portal records each consumed per-note nullifier so the same note cannot be refunded twice.

##### Visualization of derivation up to the "root of trust"

Every piece of input data the circuit and TEE consumes anchors back to `frozenArchiveRoot`:

```text
   ╔══════════════════════════════════════════════╗
   ║  Public inputs  (pinned by L1 portal):       ║
   ║    frozenArchiveRoot, l1Portal, l2Token,     ║
   ║    amount, executor, userPayloadHash,        ║
   ║    chainId, rollupVersion                    ║
   ║                                              ║
   ║  Public output:  siloedNullifier[i]          ║
   ╚══════════════════════════════════════════════╝

              ╔═════════════════════╗
              ║  frozenArchiveRoot  ║
              ╚══════════╤══════════╝
                         │  archive sibling path
                         ▼
                    blockHeader
                  ┌──────┴──────────────────┐
                  ▼                         ▼
        noteHashTreeRoot               nullifierTreeRoot
                  │                         │
            (membership)              (non-membership)
                  │                         │
                  ▼                         ▼
           uniqueNoteHash              ╔═════════════════╗
                  ║                    ║ siloedNullifier ║
                  ║                    ╚═════════════════╝
                  ║  H(noteNonce,               ║
                  ║   silo(l2Token°,            ║  silo(l2Token°,
                  ║    H(amount°, owner,        ║       H(uniqueNoteHash, NHK_app))
                  ║      slot, rand)))          ║
                  ▼                             ║  NHK_app = derive(NHK, l2Token°)
                owner ──► migration signature   ║
                  ║       over (executor°,      ║
                  ║       userPayloadHash°)     ║
                  ║                             ║
                  ║  H(publicKeys, partialAddress)
                  ▼                             ║
              publicKeys                        ║
                  ║                             ║
                  ▼                             ║
              npkMHash                          ║
                  ▲                             ║
                  ║  H(derive(NHK))             ║
                 NHK ═══════════════════════════╝

   owner, publicKeys, npkMHash, NHK and the migration signature are one input
   each for the whole proof. Only the part of the left chain above owner repeats
   per note: amount, rand, noteNonce and the two tree witnesses.
```

> _Public inputs appear in the diagram either inside a double-line box (`╔═╗`) when they enter at a single point, or inline with a `°` suffix when they participate in multiple derivations._

`amount` is additionally constrained to equal the sum of the input notes' amounts. `chainId` and `rollupVersion` are bound to the proof only for cross-chain / cross-rollup replay protection and do not feed any derivation, so they do not appear in the chain above.

The two parallel chains (left: the note is in the note hash tree; right: its nullifier is not in the nullifier tree) both descend from `blockHeader`. The right chain is only meaningful because `NHK` is forced to be the owner's key, which the circuit checks once before it loops over the notes. The migration signature verifies against `owner` (see [Migration signature](#migration-signature)).

### Reading the frozen chain

Every recovery flow above reads the L2 chain, and a live node answers those reads. After the freeze the rollup stops, and nobody will keep an archival node of a dead rollup running for as long as users have funds to recover. The snapshot service takes that role: a user captures the chain into a directory on their own machine, from an archival node and an L1 RPC, while an archival node still exists. The user can then serve that directory for all recovery routes.

A wallet uses the snapshot to synchronize its private state and obtain refund witnesses. The snapshot serves encrypted logs and contract metadata. The wallet supplies keys and decodes the events. Historical resolver sender metadata remains a deployment input when the shared L1 operator entry changes. A snapshot does not capture that L1 registry.
