# Oxide Formal Specification (v0.1)

> First-pass formalization target for Lean. Mechanical translation of `DESIGN.md` into a state-transition system with named predicates; predicate bodies are intentionally one level shy of fully expanded (marked `*_ok`) so we can align on shape before committing to detail. See §11 for what the current implementation pins down and §12 for where it still falls short.

## §0 Statement of intent

We prove: **even when the adversary has full control over the private-kernel circuits, the Oxide L1 bridge is solvent.** Concretely, no `T_l1withdraw` (or post-freeze recovery) releases value beyond a chain of legitimate, non-double-spent operations rooted in honest L1 deposits.

What we *assume* (out of proof scope):

- soundness of cryptographic primitives — Grumpkin-Poseidon2 Schnorr (L2-side, §3), Secp256k1 ECDSA (L1-side, §3), sha256 / poseidon2 hashes, Merkle membership;
- correctness of committee-enforced derivations: AVM execution, `kpi → tx_effects`, tree insertion rules, block/checkpoint/epoch building;
- TEE attestation (AWS Nitro PCR0 binding) — every registered enclave key actually executes the spec'd enclave code;
- `AssertedToken.upgradeDelay = ∞`, and AssertedToken has no public surface beyond the bridge interface;
- correctness of the L1 enclave-registration mechanism that populates `$teeBindings` (`TEEPortal.sol::addTee`) and the L1→L2 propagation message that mirrors it into `approved_signers` on L2 (`AssertedTokenContract::consume_signer_registration`).

## §1 State

```text
PortalState                                          -- on-L1 portal contract storage (TEEPortal.sol)
  locked                       : Nat                 -- escrowed underlying balance (Σ deposits − Σ releases)
  withdrawals_spent            : Set Field           -- $isWithdrawalSpent: digests already consumed (replay set)
  tee_bindings                 : Map EthAddr GrumpkinKey -- $teeBindings: ECDSA addr ↦ paired Grumpkin (x,y)
  rollup_version               : Nat                 -- ROLLUP_VERSION immutable; migration boundary
  l2_bridge                    : Field               -- $l2Bridge: paired AssertedToken contract addr
  initialized                  : Bool                -- $initialized: one-shot init flag
  caps                         : CapsState           -- rate-limited deposit cap (Caps.sol; orthogonal to safety)
  freeze                       : Option FrozenSnap   -- $frozen + four snapshot fields; irreversible once Some
  forced_exit_nullifiers_spent : Set Field           -- $isForcedExitNullifierSpent: replay set for note recovery

FrozenSnap                                           -- captured atomically by TEEPortal.freeze()
  checkpoint_number  : Nat                           -- $freezeCheckpointNumber
  epoch_number       : Nat                           -- $freezeEpochNumber
  archive_root       : Field                         -- $freezeArchive (last proven archive at freeze time)
  epoch_out_hash     : Field                         -- $freezeEpochOutHash (frozen epoch's outbox accumulator)

L2Trusted                                            -- the committee-guaranteed slice
  l1_to_l2_msgs      : Set L1L2Msg                  -- writable only from L1
  public_data        : Map Slot Field               -- writable only via public AVM; carries `approved_signers`
  archive            : List BlockHeader             -- committee-built
  proven_archive     : Set Root                     -- proven subset of archive
  nullifiers         : Set Nullifier                -- write-anywhere; dedup'd
  tx_effects         : Map TxHash TxEffects         -- derived from kpi

GlobalState ≔ (PortalState, L2Trusted)
```

## §2 Adversary

For each block the adversary picks `kpi : PrivateToPublicKernelCircuitPublicInputs`. The committee derives `TxEffects(kpi)` and inserts the result subject to:

- (C1) duplicate nullifiers rejected;
- (C2) public-call effects derived faithfully from `kpi.public_call_requests` via AVM;
- (C3) tree-insertion rules followed;
- (C4) blocks / checkpoints / epochs honestly built;
- (C5) `kpi.constants.{chain_id, version}` matches the rollup for inclusion.

Subject to (C1)–(C5), the adversary has free choice of: `note_hashes`, `nullifiers`, `l2_to_l1_msgs`, `private_logs`, `class_log_hashes`, `public_call_requests` (incl. `msg_sender`), `fee_payer`, `gas_used`, `expiration_timestamp`. This subsumes the threat surface enumerated in `attacker-capabilities.md` §`PrivateToPublicKernelCircuitPublicInputs`.

## §3 Cryptographic oracles

```text
verify_grumpkin_schnorr : (pkX,pkY) → [Field] → GrumpkinSig → Prop  -- Poseidon2 challenge (§4)
verify_ecdsa            : EthAddr   → Hash    → EcdsaSig    → Prop  -- Secp256k1, used on L1
hash_sha256             : Bytes  → Hash
hash_poseidon2          : [Field] → Field
merkle_in               : Field → Root → Path → Prop
```

Axioms:

- (A1g) `verify_grumpkin_schnorr (x,y) m σ ↔ ∃ sk ∈ GrumpkinScalar, derive_grumpkin(sk) = (x,y) ∧ schnorr_sign_p2(sk, m) = σ`
- (A1e) `verify_ecdsa addr h σ ↔ ∃ sk ∈ Secp256k1Scalar, ecrecover(h, σ) = addr_from(derive_secp(sk))`
- (A2) `hash_sha256` and `hash_poseidon2` are collision-free
- (A3) `merkle_in e r π → e ∈ leaves(r)`
- (A4) once `r ∈ archive_t` and `merkle_in e r π`, the proof persists for all `t' ≥ t` (archive monotonicity)

## §4 Cryptographic objects

The implementation collapses what DESIGN calls "the enclave's signature" into one parametric preimage, with two on-L1 wrappers for finalization. We mirror that here.

```text
TeeSignedData                                         -- L2-side preimage; signed via Grumpkin-Poseidon2-Schnorr
  domain               : 0 (NOTE) | 1 (EXIT)
  anchor_block_hash    : BlockHash
  token_address        : AztecAddress
  signed_commitment    : Field                        -- siloed note hash (NOTE) or exit msg hash (EXIT)
  required_nullifiers  : [Field; 10]                  -- MAX_EFFECTS, zero-padded
  tee_notes            : [Field; 10]                  -- siloed note hashes the tx binds itself to
  exit_message_hashes  : [Field; 1]                   -- MAX_EXITS, zero-padded
                                                      -- (= teeExits in DESIGN; capped at 1 today)

GrumpkinSig                                           -- 4×Field split of (s, e) over Grumpkin (s_lo,s_hi,e_lo,e_hi)

WithdrawalDigest    = sha256( txHash ‖ exitMessageHash )                        -- TEE-only nullifier of an exit op
ExitFinalDigest     = sha256( DOMAIN_EXIT_FINALIZED(1) ‖ archiveRoot(32)
                              ‖ WithdrawalDigest(32) ‖ messageHash(32) )         -- L1-side preimage; signed via ECDSA
ForcedExitDigest    = sha256( DOMAIN_FORCED_EXIT(1) ‖ archiveRoot ‖ amount
                              ‖ recipient ‖ nullifier_0 ‖ … ‖ nullifier_9 )     -- L1-side; signed via ECDSA

AssertedNote                                          -- L2-private note (asserted_note.nr)
  amount        : u128
  randomness    : Field                               -- prover-chosen, derived from a per-tx seed capsule
  signature     : GrumpkinSig                         -- delivered with the note; not in compute_note_hash
```

A Grumpkin-Schnorr signature over `TeeSignedData` validates iff `verify_grumpkin_schnorr (pkX,pkY) (poseidon2_serialize sd) σ`. An ECDSA signature over a final digest validates iff `verify_ecdsa addr digest σ` and `addr ∈ dom(tee_bindings)`.

## §5 Honest transitions

L1-side, observable to the proof (`l1-contracts/src/oxide/TEEPortal.sol`):

```text
-- user locks `Amount` of underlying and emits an L1L2Msg with `RecipientHash`
-- (which hides the L2 recipient via the stealth-tag construction in §11);
-- gated by Predicate KYC and per-tx / per-rate caps (Caps.sol).
T_deposit         PortalState × Amount × RecipientHash × KycToken → PortalState

-- user releases funds on L1 by presenting (a) the L2→L1 exit message
-- preimage, (b) a TEE ECDSA cosignature over `ExitFinalDigest`, (c)
-- outbox membership proof, (d) a `_checkpointNumber` whose archive root
-- is proven (≤ ROLLUP.getProvenCheckpointNumber()). Updates `withdrawals_spent`
-- and decrements `locked`. Disabled once `freeze` is Some.
T_l1withdraw      PortalState × ExitMsg × L1Cosig × OutboxProof × Nat → PortalState

-- emergency / migration action: writes a `FrozenSnap` into `freeze` and
-- disables the normal withdraw path. Open to the owner unconditionally,
-- and to anyone once the rollup is no longer canonical (REGISTRY.getCanonicalRollup()).
-- Irreversible.
T_freeze          PortalState                                       → PortalState

-- post-freeze recovery for L2 withdrawals already initiated before the freeze.
-- For epochs ≤ freeze epoch: outbox consume + (only when in the freeze epoch)
-- a Merkle membership against `freeze.epoch_out_hash` with matching path length;
-- TEE cosig is anchored to `freeze.archive_root`.
T_recover_msg     PortalState × ExitMsg × OutboxProof × FrozenProof × L1Cosig → PortalState

-- post-freeze recovery for users who never initiated an L2 withdrawal: a Noir
-- proof shows the user owned unspent notes in the frozen archive summing to
-- `Amount`. Each provided nullifier is checked against (and added to)
-- `forced_exit_nullifiers_spent` for replay protection. Public inputs:
-- (archiveRoot, amount, recipient, nullifier_0..n) padded to 13 slots.
T_recover_notes   PortalState × NoirProof × Set Nullifier × Recipient × Amount × L1Cosig → PortalState

-- registers a TEE: writes the (eth_addr, grumpkin_x, grumpkin_y) binding into
-- `$teeBindings` AND emits an L1→L2 message that the AssertedToken contract
-- consumes via `consume_signer_registration` to mirror the Grumpkin key into
-- `approved_signers` on L2. The two writes are bound by the inbox content hash.
T_register_pk     PortalState × EthAddr × (Field,Field) → PortalState × L1L2Msg
```

**Type glossary.**

- `Amount : Nat` — token amount, must fit `u128`.
- `RecipientHash : Field` — `sha256_to_field(DOMAIN_MAGIC(16) ‖ chainId(32) ‖ portal(32) ‖ stealth_tag(32))`, where `stealth_tag = sha256_to_field(secret(32) ‖ recipient(32))` (§11). Hides the L2 recipient from L1 observers.
- `KycToken` — opaque `IPredicate.verify` input; black-boxed (§10).
- `ExitMsg : { recipient, amount }` — preimage of the L2→L1 message content, ABI-encoded as `withdraw(address,uint256)`.
- `L1Cosig` — `(ExitFinalDigest, signer_addr, σ)` for `T_l1withdraw` / `T_recover_msg`; `(ForcedExitDigest, signer_addr, σ)` for `T_recover_notes`. In every case `signer_addr ∈ dom(tee_bindings)`.
- `OutboxProof` — `(epoch, leafIndex, currentPath)` consumed by `IOutbox.consume`; the rollup outbox is the source of truth for L2→L1 message membership.
- `FrozenProof` — Merkle path `_frozenPath` against `freeze.epoch_out_hash`, only required when `epoch == freeze.epoch_number`.
- `NoirProof` — ZK proof verified by `FORCED_EXIT_VERIFIER.verify(_proof, publicInputs)` showing ownership of unspent notes in the frozen archive (§DESIGN `withdrawFrozenNotes`).
- `L1L2Msg` for `T_register_pk` — `sendL2Message(actor=l2_bridge, content=sha256_to_field(abi("register_signer(address,bytes32,bytes32)", tee, x, y)), CONSTANT_SECRET_HASH)`.

L2-side, opaque to L1 except via `archive` / `public_data` reads:

```text
-- one block of effects from an adversarial kpi (§2): updates `tx_effects`,
-- `nullifiers`, and (for honest public calls) `public_data`. Adversarial only
-- in what kpi is chosen — kpi → effects derivation is committee-enforced.
T_block_step      L2Trusted × kpi      → L2Trusted

-- committee consumes a deposit's L1L2Msg into the trusted message tree;
-- triggered by an L1-side T_deposit having occurred earlier
T_l1_to_l2        L2Trusted × L1L2Msg  → L2Trusted
```

Enclave functions (pure, stateless — no I/O beyond their inputs). The current code packages all four roles into one `TeeSigner` class (`yarn-project/end-to-end-oxide/src/tee/signer.ts`); the spec keeps them as separate logical entry points so legitimacy is straightforward to define.

```text
-- attests creation of a "claim" note backed by an unconsumed L1 deposit: a
-- DepositClaim is folded into TokenOperation.deposits, and signTokenOperation
-- emits one Grumpkin-Schnorr per created note. (e_sign_claim is the deposit
-- arm of e_sign_note.)
e_sign_claim   ClaimInputs           → Option GrumpkinSig

-- attests creation of a transferred / change note, with no exit. Validates
-- each spent note end-to-end (§6) and conserves value.
e_sign_note    SpendInputs × OutNote → Option GrumpkinSig

-- attests an exit + optional change: produces (i) Grumpkin-Schnorr for any
-- change note, (ii) Grumpkin-Schnorr for the exit message under domain=EXIT.
e_sign_exit    SpendInputs × ExitMsg → Option (Option GrumpkinSig × GrumpkinSig)

-- step-2 of withdrawal: once the burn tx is included and the archive root
-- is proven, produces the Secp256k1 ECDSA signature over `ExitFinalDigest`.
e_sign_final   FinalInputs           → Option L1Cosig

-- step-2 of forced exit: produces the Secp256k1 ECDSA signature over
-- `ForcedExitDigest` after re-validating the spent notes against the
-- frozen archive (incl. low-nullifier non-inclusion proofs).
e_sign_forced  ForcedExitInputs      → Option L1Cosig
```

Each returns `Some` iff its validation predicate (§6) holds.

## §6 Validation predicates (skeleton)

Each `*_ok` is a named atomic predicate to expand one level deeper in v1. The predicate bodies below mirror `noir-projects/asserted_token_contract/src/validation.nr::validate_note` (sync-side, §11) and `yarn-project/end-to-end-oxide/src/tee/signer.ts::validateSpends` (TEE-side); the two are intended to be symmetric and any divergence is a bug worth flagging.

```text
EnclaveSpendValid s sp ≔
   addr_preimage_ok            sp.owner sp.preimage
 ∧ nsk_ok                      sp.nsk   sp.preimage          -- npk_m matches the master nullifier secret key
 ∧ ancestor_effects_proof_ok   sp.creation_effects sp.hints sp.op_anchor   -- check_ancestor_effects_hints
 ∧ siloed_unique_match         sp.creation_effects sp.spent_note           -- exactly one unique-note-hash match
 ∧ has_log sp.creation_effects "oxideTeeNotes"                ∧ silo(sp.spent_note) ∈ teeNotes
 ∧ has_log sp.creation_effects "oxideTeeRequiredNullifiers"   ∧ all reqNulls present in tx nullifiers
 ∧ has_log sp.creation_effects "oxideTeeMetadata"
 ∧ has_log sp.creation_effects "oxideTeeExitMessageHashes"    ∧ each exitHash ∈ tx.l2_to_l1_msgs
 ∧ teeMetadata.anchor   is_ancestor_of   sp.op_anchor
 ∧ verify_grumpkin_schnorr (teeMetadata.pkX, teeMetadata.pkY)
                            (poseidon2_serialize TeeSignedData{NOTE, …}) sp.note_sig
 ∧ enclave_pk_registered_at  teeMetadata.signer  s.public_data  sp.creation_effects.anchor
                                                                -- TODO: TEE-side check (§12.2)

EnclaveExitValid s sp exit ≔
   ∀ in ∈ sp.inputs. EnclaveSpendValid s in
 ∧ Σ in.amount  +  Σ deposit.amount  =  Σ created.amount  +  exit.amount
 ∧ exit_msg_hash_matches  exit  sp.exit_params
 ∧ exit.message_hash ∈ sp.creation_effects.l2_to_l1_msgs                  -- bound on creation
 ∧ verify_grumpkin_schnorr  …  TeeSignedData{EXIT, signedCommitment = exit.message_hash, …}

EnclaveFinalValid s ctx ≔
   ancestor_effects_proof_at_archive_ok ctx.exit_effects ctx.hints ctx.archive_root
 ∧ exit_signature_chain_ok               ctx.exit_sig    ctx.archive_root
 ∧ exit_message_in                       ctx.exit_effects ctx.exit_message_hash
 ∧ ctx.archive_root  is proven           (i.e. checkpoint ≤ getProvenCheckpointNumber)
 ∧ verify_ecdsa  ctx.signer_addr  ExitFinalDigest(ctx.archive_root, withdrawalDigest, ctx.exit_message_hash)
                  ctx.ecdsa_sig
 ∧ ctx.signer_addr ∈ dom(s.tee_bindings)

EnclaveClaimValid s ci ≔
   merkle_in  message_hash(ci)  ci.anchor.l1l2root  ci.proof
 ∧ message_hash(ci) =
     L1ToL2Message(L1Actor(portal,chainId), L2Actor(l2Bridge,rollupVersion),
                   get_claim_content_hash(stealth_recipient_hash(ci.secret, ci.recipient,
                                                                  portal, chainId), ci.amount),
                   CONSTANT_SECRET_HASH, ci.leafIndex).hash()
 ∧ ci.required_nullifier = computeL1ToL2MessageNullifier(l2Bridge, message_hash(ci), CONSTANT_SECRET=0)
```

## §7 Legitimacy (inductive)

`Legit : GlobalState → Note → Prop` and `LegitExit : GlobalState → ExitMsg → Prop`.

`Legit s n` if either:

- **(deposit)** ∃ `m ∈ s.l1_to_l2_msgs`, `m.amount = n.amount`, `m.recipient_hash = stealth_recipient_hash(secret, n.owner, portal, chainId)`, `nullifier_for_l1_msg(m) ∈ s.nullifiers`, and `n.signature` is the output of `e_sign_claim` with `required_nullifiers ⊇ {nullifier_for_l1_msg(m)}`;
- **(transfer)** ∃ ancestor state `s' ⊑ s`, ∃ notes `n₁..n_k`, with `∀i. Legit s' nᵢ`, `Σ nᵢ.amount + Σ deposit.amount = n.amount + Σ change.amount + Σ exit.amount` (overall conservation), `∀i. null(nᵢ) ∈ s.nullifiers`, and `n.signature` produced by `e_sign_note` whose `required_nullifiers ⊇ {null(nᵢ)}` and `tee_notes ∋ silo(n)`.

`LegitExit s e` similarly: ∃ ancestor `s' ⊑ s`, input notes all `Legit s'`, an optional `Legit` change note, `e.amount` and `e.recipient` matching the `e_sign_exit` output bound to `e.message_hash`. The (transfer) arm is now exercised by `AssertedTokenContract::transfer` — it is no longer a dead branch.

## §8 Safety theorem

```text
Theorem (Bridge solvency).
  ∀ trace τ from initial state.
  ∀ release step in τ producing (recipient_i, amt_i)            -- T_l1withdraw, T_recover_msg, or T_recover_notes
    ∃ injection φ : releases(τ) → disjoint LegitExit chains
    such that φ(i).amount = amt_i ∧ φ(i).recipient = recipient_i.

  Corollary:
    state_after(τ).locked ≥ Σ deposits(τ) − Σ releases(τ) ≥ 0.
```

## §9 Lemma decomposition

| #  | Lemma                                                                                                                          | Discharges            |
|----|--------------------------------------------------------------------------------------------------------------------------------|-----------------------|
| L1 | `e_sign_note s sp = Some _ ⇒ Legit s sp.spent_note`                                                                            | inductive note step   |
| L2 | sync-side validation predicate (`validation.nr::validate_note`) ⇒ `Legit` (recipient without enclave roundtrip)                 | recipient trust       |
| L3 | a sig with `required_nullifiers = R` is unspendable until `R ⊆ s.nullifiers`                                                   | cross-tx replay       |
| L4 | `tee_notes` / `exit_message_hashes` ⇒ no intra-tx duplication of the signed binding set                                         | within-tx replay      |
| L5 | `T_l1withdraw` succeeds with cosig over a *proven* archive ⇒ `LegitExit s e`                                                   | direct withdraw step  |
| L6 | `T_recover_msg` ∪ `T_recover_notes` partitions the post-freeze legitimate balance, with the frozen-nullifier mapping disjoint  | migration soundness   |
| L7 | every successful release `(recipient, amount)` is bounded by the sum of legit exit chains terminating at `recipient`            | per-user containment  |
| L8 | `withdrawals_spent` and `forced_exit_nullifiers_spent` are monotone; replay rejected                                            | direct                |

Safety theorem (§8) follows from L5 + L6 + L7 + L8 by induction on trace length, with L1–L4 used inside L5 and inside the message branch of L6.

## §10 Out of scope

- **Fee-juice manipulation** — kernel can set arbitrary `fee_payer` and impersonate `msg_sender` to FeeJuice. Real but orthogonal to bridge solvency.
- **Contract upgrade scheduling** — kernel can call `InstanceRegistry` as anyone. Mitigated at deployment by `AssertedToken.upgradeDelay = ∞`; assumed (§0).
- **AuthRegistry manipulation** — irrelevant: AssertedToken authorizes spends via NSK, not account-abstraction authwits.
- **Note-delivery liveness** — DESIGN §"big caveat" makes it explicit that AssertedToken notes have unconstrained delivery; we don't model availability.
- **KYC / Predicate hook** — black-boxed as an admission predicate on `T_deposit`; deposit caps (`Caps.sol`) are likewise outside the safety statement (they bound liveness, not solvency).
- **AA-compromised owners** — DESIGN §"Known limitations": balances owned by escrow contracts or AA-keyed users are out of the trust boundary.

## §11 Implementation pinning (read against `mitch/formal-spec`)

Each entry cites the file(s) that pin the answer in the current tree.

**`silo(·)` formula; does the note hash include the enclave sig?**

```
inner_note_hash = poseidon2_with_separator(
  [amount, owner, BALANCES_STORAGE_SLOT(=3), randomness], DOM_SEP__NOTE_HASH)
siloed_note_hash = compute_siloed_note_hash(token_address, inner_note_hash)
unique_note_hash = compute_unique_note_hash(
  compute_note_hash_nonce(first_nullifier_in_tx, indexInTx), siloed_note_hash)
```

(`noir-projects/asserted_token_contract/src/asserted_note.nr:24-35`, mirrored in `yarn-project/end-to-end-oxide/src/tee/signer.ts:482-486`, where `BALANCES_STORAGE_SLOT = 3`.)

The `signature` field is part of the `AssertedNote` struct (so it is *delivered* with the note and re-checked on receive) but is **not** an input to `compute_note_hash`. Binding to the TEE attestation is enforced via the four DA logs (`oxideTeeNotes` / `oxideTeeRequiredNullifiers` / `oxideTeeMetadata` / `oxideTeeExitMessageHashes`) plus the L1 ECDSA cosig flow.

**Signed-preimage formulae.**

The implementation collapses the three v0 digest flavours into one parametric Grumpkin-Schnorr preimage and two on-L1 ECDSA digests (`yarn-project/end-to-end-oxide/src/tee/types.ts:64-86`, `yarn-project/end-to-end-oxide/src/tee/oxide/digest.ts`):

```
TeeSignedData.toFields() =
   [domain, anchorBlockHash, tokenAddress, signedCommitment]
  ‖ requiredNullifiers[10] ‖ committedSiloedNoteHashes[10] ‖ exitMessageHashes[1]
  -- consumed by Grumpkin-Schnorr-Poseidon2 (signer.ts:670-688; verify in
  --   noir-projects/asserted_token_contract/src/schnorr.nr:57-95).

WithdrawalDigest    = sha256( txHash ‖ exitMessageHash )                             -- signer.ts:752-755
ExitFinalDigest     = sha256( 0x02 ‖ archiveRoot ‖ WithdrawalDigest ‖ messageHash )  -- digest.ts:46-57
ForcedExitDigest    = sha256( 0x03 ‖ archiveRoot ‖ amount ‖ recipient
                              ‖ nullifier_0 ‖ … ‖ nullifier_9 )                       -- digest.ts:59-65
```

The L1 portal binds its own `ROLLUP_VERSION` / `$l2Bridge` at deployment, and rebuilds `messageHash` / `archiveRoot` from inputs (`TEEPortal.sol:280-296`). There is **no** `encConfig` (chain id, portal addr, etc.) embedded in the L1 final digest, and no L1-block-hash binding via EIP-2935 — the TEE is bound to its bridge by `BridgeContext` at construction (`signer.ts:115-122`), and L1 view of the rollup is bound through the proven archive root.

**Does the change note share `tee_notes` with the exit?**

Yes: a single `TokenOperation` produces one `TeeSignedData.toFields()` skeleton; per-note signatures fill `signedCommitment = siloed(change)` while per-exit signatures fill `signedCommitment = exitMessageHash`. The `committedSiloedNoteHashes[10]` field carries the change note's siloed hash, and `exitMessageHashes[1]` carries the exit. Both note and exit signatures sign the same fully-populated set (`signer.ts:584-697`).

**Log encoding for `requiredNullifiers`, `teeNotes`, `teeExits`, `teeMetadata`.**

DESIGN's four logs are emitted as **four separate private logs**, each tagged at `private_logs[i].fields[1]` with the constant tag (`noir-projects/asserted_token_contract/src/da.nr:17-33`, `yarn-project/end-to-end-oxide/src/tee/da_extractors.ts:9-13`):

```
oxideTeeNotes               -- [Field; MAX_EFFECTS=10]
oxideTeeRequiredNullifiers  -- [Field; MAX_EFFECTS=10]
oxideTeeMetadata            -- (pubKeyX, pubKeyY, anchorBlockHash)
oxideTeeExitMessageHashes   -- [Field; MAX_EXITS=1]
```

Sync-side and TEE-side both reject any tx that doesn't contain *exactly one* of each tag (`validation.nr::find_tagged_da_component`, `da_extractors.ts::findTaggedDaComponentIndex`). Required-nullifier inclusion in `tx.nullifiers` and exit-hash inclusion in `tx.l2_to_l1_msgs` are checked directly against the tx effects (`validation.nr:123-162`, `signer.ts:329-361`). The publishing path is `AssertedTokenContract.publish_da` (`main.nr:189-221`), called as a multicall sibling of `claim` / `withdraw` / `transfer`; `publish_da` is the only emitter of these tags.

**Definition of `nullifier_for_l1_msg`.**

`computeL1ToL2MessageNullifier(l2Bridge, messageHash, CONSTANT_SECRET = Fr.ZERO)` (`signer.ts:422`); pinned on the L1 side by `TEEPortal.sol::CONSTANT_SECRET_HASH = 0x1f8e…2250`.

**Stealth-address recipient-identity equivalence.**

```
recipientHash = sha256_to_field( DOMAIN_MAGIC[16] ‖ chainId(32) ‖ portal(32) ‖ stealth_tag(32) )
stealth_tag   = sha256_to_field( secret(32) ‖ recipient(32) )
DOMAIN_MAGIC  = "OXIDE_BRIDGE_V1\0"
```

(`noir-projects/asserted_token_contract/src/content_hash.nr:97-133`, mirrored in `yarn-project/end-to-end-oxide/src/tee/oxide/content_hash.ts:45-65`.)

A recipient is identified by the pair `(secret, recipient_addr)`; two deposits with the same address but different secrets are distinct claims. L7's per-user containment quotients on `recipient_addr`; the `secret` is recipient-only knowledge.

**`archive_proven` predicate; freeze interaction.**

Checkpoint-grained, enforced **explicitly** by `TEEPortal.sol::withdraw`: `_checkpointNumber ≤ ROLLUP.getProvenCheckpointNumber()` and `archiveRoot = ROLLUP.archiveAt(_checkpointNumber) ≠ 0` (`TEEPortal.sol:282-285`). `IOutbox.consume` is also gated on the epoch root being committed by the rollup, which only happens once the epoch is proven — the in-portal check fails earlier and more explicitly, but the outbox is the redundant source of truth.

**Freeze: implemented.** `TEEPortal.sol::freeze` (line 301) snapshots `(checkpointNumber, epochNumber, archiveRoot, epochOutHash)` into `$freeze*` and disables `deposit` / `withdraw`. Anyone may call once the rollup is no longer canonical (`REGISTRY.getCanonicalRollup() ≠ ROLLUP`); the owner may call unconditionally. Recovery is split between `withdrawPendingMessage` (line 373; outbox + frozen path against the freeze epoch) and `withdrawFrozenNotes` (line 331; `FORCED_EXIT_VERIFIER` Noir proof + `forced_exit_nullifiers_spent` replay set). §5's `T_freeze`, `T_recover_msg`, `T_recover_notes` and §9 L6 are now executable obligations rather than aspirational placeholders.

**`EnclaveClaimValid` checks beyond the membership proof.**

`TeeSigner.validateDeposits` (`signer.ts:371-429`) requires:

- the inbox sibling path has length `L1_TO_L2_MSG_TREE_HEIGHT`;
- `messageHash` recomputed by the TEE from `(secret, recipient, portal, chainId, amount, leafIndex)` via `getClaimContentHash(stealth_recipient_hash(...), amount)` and the `L1ToL2Message` constructor — caller cannot point at an unrelated inbox leaf;
- inbox membership against `operation.anchorBlockHeader.state.l1ToL2MessageTree.root`;
- `messageNullifier = computeL1ToL2MessageNullifier(l2Bridge, messageHash, CONSTANT_SECRET=Fr.ZERO)` is folded into `requiredNullifiers` so the spend-side `validateRequiredNullifiers` invariant binds the signature to the consumed deposit.

There is currently no L2 `consume_l1_to_l2_message`-equivalent preflight on the TEE side comparable to the prior code's "best-effort `hasNullifier`" check; the tx that spends the claim note will fail to land if the message is not consumable.

## §12 Implementation deviations from DESIGN

The POC simplifies several pieces of DESIGN. Each is a place where the proof either has nothing to bite into yet, or proves something narrower than DESIGN intends. The list is materially shorter than v0 — the freeze migration, transfer flow, and TEE input-validation gaps that v0 flagged are all closed.

1. **TEE-side signer registry not yet checked at the past anchor.** `TeeSigner.validateSpends` and `signExitFinalization` carry `TODO: validate that the signer is registered on L1` (`signer.ts:508`, `signer.ts:732`); only the cryptographic correctness of the past attestation is verified, not its membership in `tee_bindings` at the time of creation. Sync-side validation (`validation.nr::validate_signer_registration`) reads `approved_signers` at the **PXE head**, not at `metadata.anchor_block_hash`, so it tolerates de-listed signers if their notes are still in flight. **§6's `enclave_pk_registered_at` predicate is the load-bearing assumption we currently rely on past §0 — closing this gap is required before L1 / L5 are proven against the code.**
2. **`AssertedTokenContract::add_approved_signer_unchecked` test escape hatch** (`main.nr:58-61`) lets anyone write to `approved_signers` without going through L1. Annotated as a TODO to remove. The sync-side proof should treat this entry point as adversarial input — i.e. `approved_signers ⊋ enclave_pks_known` is possible in dev tree state.
3. **`TEEPortal.addTee` is owner-only with no on-chain attestation gate.** Same shape as v0 §12.8: DESIGN §Setup explicitly puts the registration logic out of scope; the POC's owner-only registry is the placeholder. Spec §0 must continue to treat `tee_bindings` as adversary-resistant only by assumption on the periphery. The L1→L2 propagation message is now bound by the inbox content hash, so the L2 mirror is at least as restricted as the L1 registry.
4. **Caller-supplied `note.randomness`.** `AssertedNote::create` derives `randomness = poseidon2(seed_capsule, side_effect_counter)` (`asserted_note.nr:69-98`); the seed itself is a caller-controlled capsule. `silo(·)` is therefore a function of public inputs *plus* a per-tx caller-controlled seed — the prover-chosen freedom is gone, but the seed is not yet pinned to public inputs alone.
5. **`MAX_EXITS = 1`.** Each TEE-attested operation may emit at most one L2→L1 exit (`da.nr:15`, `types.ts:42`). DESIGN allows multiple; this is a POC-level cap. Spec §4's `exit_message_hashes : [Field; 1]` and §5's `T_l1withdraw` apply per-exit, so the cap is benign for safety as long as it's enforced (and it is, on both sides).
6. **No multi-token bundling.** Comment at `signer.ts:626-628` notes "do multiple token address operations in one go, running the tee once per tx" is future work. `tee_notes` is therefore the siloed-note-hash set of *one* token, not the union the DESIGN §Transfer permits.
7. **TODO: verify low-nullifier non-inclusion is bound to the frozen archive nullifier root, not the spend's own anchor block.** `signForcedExitFinalization` validates non-inclusion against `operation.anchorBlockHeader.state.partial.nullifierTree.root` (`signer.ts:801-805`), but the L1 verifier signs over `freeze.archive_root`. The two are equal in the honest case (caller picks `operation.anchor = freeze.archive_root`); the spec should require this equality explicitly in §6's `EnclaveForcedExitValid`.

---

**Next step.** With §11 freshly pinned to the current tree, the proof targets that have actual code behind them are: §9 L8 (already discharged in `formal/Oxide/Oxide.lean`), §9 L3 (likewise), §9 L1 (now blocked on §12.1 rather than the bigger v0 §12.2 gap), and §9 L6 (newly executable). Recommend attacking **L6 first**: `T_freeze` is a pure on-L1 transition with a snapshot that's easy to reason about, and the disjointness argument for `T_recover_msg ∪ T_recover_notes` falls out of the `freeze.epoch_out_hash` boundary plus `forced_exit_nullifiers_spent` monotonicity. L1 / L5 stay blocked on §12.1 (the at-anchor signer-registry check) — closing that TODO is the single highest-leverage code change for the proof.

> Note: `formal/Oxide/Oxide.lean` was written against the v0 spec and refers to `packages/tee/src/phases/afternoon.ts:43-101`. That file no longer exists in the new tree; the Lean file's `impl_does_not_satisfy_contract` example is also a stale artifact of v0 §12.2. The Lean encoding will need a parallel refresh whenever this v0.1 spec is committed.
