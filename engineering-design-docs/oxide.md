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
- [FPC funding cut](#fpc-funding-cut)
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

| Actor                | Description                                                                                                                                                                                          |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **User**             | Holds private notes on L2. Initiates deposits, transfers, and withdrawals.                                                                                                                           |
| **Enclave**          | An AWS Nitro Enclave TEE that verifies operations and signs assertions. Stateless, processes one request at a time, retains nothing other than its signing keys. Anyone can run one.                 |
| **Enclave operator** | The EC2 host running an enclave. Untrusted: only sees ciphertext (and message sizes) on requests and a single plaintext "fetch attestation" RPC.                                                     |
| **L1 Portal**        | Smart contract on Ethereum (`OxidePortal`) that escrows deposited funds, processes withdrawals, allow-lists enclave measurements, registers enclave signers, and exposes post-freeze recovery paths. |
| **Reward Pool**      | Smart contract on Ethereum pinned by the L1 Portal as the only caller allowed to drain accrued prover tips from the portal's escrow.                    |
| **FPC Funder**       | Smart contract on Ethereum (`FPCFunder`) that receives the cut the portal skims from deposits and withdrawals, and converts it into fee juice for the L2 FPC ([fpc_funding.md](./fpc_funding.md)).   |
| **Oxide Token**      | L2 token contract. Integrated portal logic for simplicity.                                                                                                                                           |
| **Refund circuits**  | Standalone Noir circuits + Honk verifiers on L1 — one per refund flow — that let users recover funds directly from a frozen archive without any L2 cooperation.                                      |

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

Since all these validations occur "after the fact", **this token is not composable autonomously**. You can't, for example, create a contract that gives you a different token in exchange for oxide token, since you can be sending notes that don't carry the appropriate signatures, or that don't follow the rules. Transport-wise, notes and transfer events use the protocol's constrained-delivery sequence, so a recipient discovers them; note _validity_, however, remains unconstrained by the circuits and is checked after the fact at discovery, which is what blocks autonomous composability.

## Setup

### L1

The `OxidePortal` contract needs some initialization parameters:

- A `Caps` configuration: global bucket cap and a refill rate. The per-tx amount cap is a fixed protocol constant, not a deploy parameter. It sits above the client-facing deposit limit: the SIPA swaps a USDC or USDT funding into DAI before it deposits, so the cap check sees the DAI amount, so the DAI amount exceeds the sent dollar amount when DAI trades below peg, and the headroom keeps those deposits clearing
- Aztec L2 deployment
- Auto-generated Honk verifiers for the refund circuits, one per refund flow

Enclave approval happens on-chain. Each registration verifies a Nitro attestation end-to-end against the AWS Nitro root CA via the on-chain `NitroValidator` and `CertManager`, and only binds an enclave if its PCR0 has been allow-listed. The owner's role is bootstrap-only: they approve a set of PCR0s during deployment, then **renounce** the ability to approve any further PCR0. Once renounced, the set of acceptable enclave images is final.

### L2

The `OxideToken` contract performs some operations on construction:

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

#### Signature budget

Each enclave instance signs at most a fixed number of ECDSA signatures. This bounds the exposure of each key: a hypothetical key-extraction bug scales with the number of signatures a key produces. At boot the instance draws an effective limit — 1,000,000 minus a random amount of up to 10%, so tees that boot together do not exhaust together. All request workers share one counter. When the counter reaches the limit, the enclave process exits and the keys die with it.

### Sealed RPC channel

Because the enclave operator is untrusted, every client-to-enclave message is HPKE-sealed (RFC 9180 mode_base, DHKEM(P-256, HKDF-SHA256), HKDF-SHA256, AES-128-GCM) to the enclave's P-256 public key. The operator-side proxy is a pure passthrough; it only ever sees ciphertext. The channel is one-shot — one sealed request, one sealed response — and its message cap is sized above the largest operation the protocol admits (64 spends, each carrying the blob fields of a creation block that fills a full checkpoint), so any legal operation fits in a single request.

Encryption hides content, not size. Sizes reveal the operation's note/withdrawal counts (public on L2 anyway - part of L2 TxEffect) plus two things that are not: which block created each spent note (requests embed the blob fields of that block and of the earlier blocks in its checkpoint), and how many nullifiers are note spends vs deposit spends.
The Aztec node used by the user upon l2 tx witness generation gets to know this info as well since user is obtaining witnesses of the notes etc.
Hence this is an information leak only if users run their own node but not their own enclave.

There is exactly one RPC the enclave answers in plaintext: `getAttestation`, which returns the COSE-Sign1 Nitro attestation containing the two pubkeys and PCR0. A fresh attestation only proves that some PCR0 enclave generated a given set of keys, so the source of truth for whether the portal trusts a given signer is the L1 portal's binding map: only enclaves whose registration succeeded on L1 appear there. Users look up signers there before sealing requests to them.

### TEE registration

Registration of a new enclave on L1 is a multi-step process driven by anyone (typically the operator). It happens in stages because verifying a full Nitro attestation on-chain in a single transaction does not fit under the EIP-7883 per-tx gas limit. The conceptual steps are:

1. The owner has previously allow-listed the enclave's PCR0 measurement
2. The Nitro CA chain (root → cabundle intermediates → enclave leaf) is verified one cert at a time and cached
3. The COSE-Sign1 attestation body is hashed and verified against the cached leaf, also cached
4. A single inline `registerTee` call ties everything together: it reparses the attestation, asserts the PCR0 is allow-listed and recent, recomputes the `user_data` preimage from the caller-supplied keys and checks it against the attestation, verifies the secp256k1 pubkey is on-curve so the L2 verification wrapper's preconditions hold, derives the enclave's L1 eth address from the pubkey via keccak (used as the storage key for the binding and as the ECDSA-recover identity for L1 withdrawal signatures), stores the binding, and emits an L1→L2 message announcing the new signer

On L2, anyone can then consume that L1→L2 message into the `approved_signers` map. From that point on, the enclave is a peer signer to all already-registered enclaves. The fleet registrar admits an enclave to traffic only after its consume tx is in a checkpointed L2 block, or after its `approved_signers` entry reads 1 at the `checkpointed` tag. A receipt at `proposed` depth is not enough, because a proposed block whose slot never checkpoints on L1 is pruned with the tx.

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

### Deployment-env manifest

Each deployment env publishes one JSON document behind CloudFront: `<deployment-env>.v4.json`, `{ "schemaVersion": "4", "deployments": [Deployment, …] }`, one self-contained entry per deployment. Its URL is the SSM parameter `/oxide/<env>/shared/deployment-env-manifest-url`, declared by the infra bootstrap.

A `Deployment` is one portal and everything a consumer needs to use it: the on-chain tuple (portal, L2 token, broadcaster, the blessed deposit and registration SIPA implementations, the three subsidy contracts (deposit, withdrawal, prover — each pays from its own reserve), operation executor, FPC funder, refund verifiers), the env handles it was built against (name registry, account metadata registry, name portal, SIPA factory, resolver, token, attestation contracts, account abstraction contracts, ENS), the two service endpoints, the ClaimFPC beneficiary pair, and provenance (`label`, `gitSha`, `rollupVersion`, `chainId`, `deployedAt`, `updatedAt`).

The rules:

- `portal` is the identity and the key of the list. It is unique and compared lowercase. `label` is the name of the deployment: the SSM scope `/oxide/<env>/versions/<label>/*`, the enclave fleet and its DNS name. Each label names one portal.
- A publish is an upsert by portal. A republish can change `gitSha`, the fleet fields (`enclaveUrl`, `pcr0`), the endpoints, the relayer identity and `updatedAt`, and can set a field that was the zero address or empty. It cannot change any other field; that is a new deployment under a new label. `deployedAt` is the first publish of the portal and never changes.
- `txAmountCap` is optional. It is the per-transaction amount cap (`TX_AMOUNT_CAP`) that is compiled into the portal, as a decimal string in raw token units. Only the desired-state deploy records it, and only for a managed label when two conditions are true: the portal is the CREATE2 address of the OxidePortal creation code that the deploy compiled, and that code contains the value. A portal taken from an existing record gets no `txAmountCap`. A reader treats a missing `txAmountCap` as unknown. After the value is recorded, it is frozen: a republish that cannot prove the value keeps the stored value, and a republish with a different value fails.
- Chain handles are frozen in the entry. A registry, ENS or factory redeploy in the env layer does not rewrite an old entry. A consumer pinned to an old entry keeps the old handles until it changes its pin.
- Membership means supported. An entry is a valid consumer pin, a migration source and a relayer watch target. Retirement removes the entry. The deploy does not retire a label, so an operator removes the entry by hand.
- The document has one shape. A reader rejects any other `schemaVersion`. A breaking change to the entry is a new document `schemaVersion` and a republish of every env.

The desired-state deploy is the only writer. Its publish phase composes each managed label's entry from the deployment spec and the resolved graph, and upserts it.
