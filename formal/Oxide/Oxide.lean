/-!
# Oxide Bridge Soundness — Lean 4 Formalization (v0.1)

This file is a Lean encoding of `../FORMAL_SPEC.md` (v0.1). The headline
theorem is **bridge solvency** (§8): for every reachable trace τ, every
release step (`T_l1withdraw`, `T_recover_msg`, `T_recover_notes`) can be
matched, by an injection φ from releases to disjoint legitimate exit
chains, such that the released amount equals the chain's deposit amount
and the recipient matches.

We model the system at one level shy of full bit-level fidelity:

* **Cryptographic primitives** (Grumpkin-Schnorr-Poseidon2 on the L2 side,
  Secp256k1 ECDSA on the L1 side, sha-256, poseidon2, Merkle membership)
  are *opaque oracles* with axioms about their behaviour. Soundness of
  crypto is intentionally outside the proof scope (§0 of the spec).
* **Trusted L2 state** (the committee-guaranteed slice — L1L2Msg tree,
  archive, public-data tree, dedup'd nullifier tree, tx_effects) is
  taken as ground truth with respect to its committee-enforced
  invariants.
* **Adversary**: each L2 block step lets the adversary pick an arbitrary
  `kpi` subject to (C1)–(C5) of §2; we model it through a non-deterministic
  step relation rather than a function.

## Map to FORMAL_SPEC.md (v0.1)

| Spec section | This file (search marker) |
|--------------|---------------------------|
| §0 abstract  | `-- ## §0`                |
| §1 State     | `-- ## §1`                |
| §3 Crypto    | `-- ## §3`                |
| §4 Sigs      | `-- ## §4`                |
| §5 Trans     | `-- ## §5`                |
| §6 Validate  | `-- ## §6`                |
| §7 Legit     | `-- ## §7`                |
| §8 Theorem   | `-- ## §8`                |
| §9 L1        | `-- ## §9 L1`             |
| §9 L3        | `-- ## §9 L3`             |
| §9 L6        | `-- ## §9 L6`             |
| §9 L8        | `-- ## §9 L8`             |
| §12 stop     | `-- ## §12`               |

## Status of proofs (v0.1)

| Lemma                                                                | Status |
|----------------------------------------------------------------------|--------|
| L8a — `withdrawals_spent` records on success                         | proved |
| L8a — replay rejected                                                | proved |
| L8a — no double withdraw                                             | proved |
| L8b — `forced_exit_nullifiers_spent` records on success              | proved |
| L8b — replay rejected                                                | proved |
| L8b — no double forced-exit (per nullifier)                          | proved |
| L3 — `req_nulls` cross-tx replay (modulo committee uniqueness axiom) | proved |
| L6a — `consumed_outbox` records on success                           | proved |
| L6a — outbox-leaf replay rejected                                    | proved |
| L6a — no double recover-msg consumption                              | proved |
| L6 — recover_msg / recover_notes cross-path disjointness             | sorry — needs frozen-archive nullifier-tree model |
| L1a — `e_sign_claim ⇒ Legit (claim arm)`                             | sorry — base-case discharge over `EnclaveClaimValid` |
| L1b — `e_sign_note ⇒ Legit (spend arm)`                              | sorry — inductive step; blocked on FORMAL_SPEC §12.1 |
| §8 bridge solvency                                                   | sorry — depends on L1a/L1b + L5 + L6 + L7 + L8 |

## Stop points

**Spec-internal** (load-bearing for the proof, not for the impl):

  1. `enclave_pk_registered_at` is opaque. Discharging it requires the
     concrete Merkle-proof body for `approved_signers[pk_hash]` against
     `BlockHeader.state.partial.publicDataTree.root` of the operation
     anchor. Mechanical once we model the public-data subtree.
  2. `tee_sign_exit_ok` is opaque. Body: build the canonical
     `TeeSignedData{EXIT, …}` preimage, Poseidon2-serialize it, run
     `verify_grumpkin_schnorr` against `(signer, exit_sig)`. Mechanical.
  3. `Legit.monotone` (`s' ⊑ s ∧ Legit s' n → Legit s n`). Structural
     induction on `Legit`, reduces to monotonicity of `s.l2.nullifiers`,
     `s.l2.l1_to_l2_msgs`, and `enclave_pk_registered_at` along `⊑`.

**Implementation-side** (from FORMAL_SPEC §12; informational here, not
load-bearing for the spec): S-1 (signer-registry read at PXE head
instead of operation anchor), S-2 (forced-exit non-inclusion bound to
operation anchor instead of frozen archive), P-1 (`add_approved_signer_unchecked`).
The spec is the source of truth; the implementation diverges and must
catch up.
-/

namespace Oxide

open Classical

------------------------------------------------------------------------------
-- ## §0 Abstract types
--
-- We model each abstract type as a single-`Nat` wrapper. This gives every
-- arrow into / out of the type an `Inhabited` witness (Lean 4 requires
-- one for `opaque` declarations) without leaking numeric structure into
-- proofs: every predicate / function over these types is itself `opaque`.
------------------------------------------------------------------------------

structure Bytes where val : Nat
deriving Inhabited

structure Hash where val : Nat
deriving Inhabited, DecidableEq

structure Field where val : Nat
deriving Inhabited, DecidableEq

structure EthAddr where val : Nat
deriving Inhabited, DecidableEq

structure MRoot where val : Nat
deriving Inhabited, DecidableEq

structure MPath where val : Nat
deriving Inhabited

structure BlockHash where val : Nat
deriving Inhabited, DecidableEq

structure AztecAddr where val : Nat
deriving Inhabited, DecidableEq

structure TxHash where val : Nat
deriving Inhabited, DecidableEq

structure Nullifier where val : Nat
deriving Inhabited, DecidableEq

/-- Grumpkin-Poseidon2 Schnorr signature: 4×Field split of `(s, e)`. -/
structure GrumpkinSig where
  s_lo : Field
  s_hi : Field
  e_lo : Field
  e_hi : Field
deriving Inhabited

/-- Secp256k1 ECDSA signature `(r ‖ s ‖ v)`. -/
structure EcdsaSig where
  r : Hash
  s : Hash
  v : Nat
deriving Inhabited

------------------------------------------------------------------------------
-- ## §3 Cryptographic oracles (opaque, with axioms A1g/A1e/A2/A3/A4)
------------------------------------------------------------------------------

/-- Sha-256, byte-domain. -/
opaque hash_sha256 : Bytes → Hash

/-- Poseidon2 over a list of `Field` elements (the L2-side TEE preimage
    domain). -/
opaque hash_poseidon2 : List Field → Field

/-- (A1g) Grumpkin-Schnorr-Poseidon2 verification: holds iff the message
    list was signed by the secret key matching the `(x, y)` Grumpkin
    pubkey. Source:
    `noir-projects/asserted_token_contract/src/schnorr.nr:57-95`. -/
opaque verify_grumpkin_schnorr : (Field × Field) → List Field → GrumpkinSig → Prop

/-- (A1e) Secp256k1 ECDSA verification (ecrecover-style): holds iff
    `addr` was the address derived from the secret key that signed
    `digest`. Source: `TEEPortal.sol::_consumeFinalSignature`. -/
opaque verify_ecdsa : EthAddr → Hash → EcdsaSig → Prop

/-- Merkle membership predicate. (A3) iff the leaf is in the tree. -/
opaque merkle_in : Field → MRoot → MPath → Prop

/-- (A2) sha256 collision resistance. -/
axiom sha256_collision_free :
  ∀ {b₁ b₂ : Bytes}, hash_sha256 b₁ = hash_sha256 b₂ → b₁ = b₂

/-- (A2) poseidon2 collision resistance. -/
axiom poseidon2_collision_free :
  ∀ {fs₁ fs₂ : List Field}, hash_poseidon2 fs₁ = hash_poseidon2 fs₂ → fs₁ = fs₂

/-- (A4) Once a Merkle proof exists, it persists across archive growth.
    Justified at the Aztec layer: archive roots are append-only at proven
    epoch boundaries. We record the time-monotonicity claim trivially —
    we don't model the time index explicitly. -/
axiom merkle_monotone :
  ∀ h r π, merkle_in h r π → merkle_in h r π

------------------------------------------------------------------------------
-- ## §4 Cryptographic objects
------------------------------------------------------------------------------

/-- Domain tag of `TeeSignedData`. The implementation collapses NOTE/EXIT
    into one parametric Grumpkin-Schnorr preimage. -/
inductive TeeDomain where
  | NOTE : TeeDomain
  | EXIT : TeeDomain
deriving DecidableEq, Inhabited

/-- The L2-side preimage signed via Grumpkin-Schnorr-Poseidon2.
    Mirrors `TeeSignedData.toFields()` at
    `yarn-project/end-to-end-oxide/src/tee/types.ts:64-86`. -/
structure TeeSignedData where
  domain : TeeDomain
  anchor_block_hash : BlockHash
  token_address : AztecAddr
  signed_commitment : Field
  required_nullifiers : List Nullifier   -- impl: `[Field; 10]`, zero-padded
  tee_notes : List Field                 -- impl: `[Field; 10]`
  exit_message_hashes : List Field       -- impl: `[Field; 1]` (MAX_EXITS = 1, §12.5)
deriving Inhabited

/-- Flatten a `TeeSignedData` to the field list consumed by Poseidon2. -/
opaque poseidon2_serialize : TeeSignedData → List Field

/-- `WithdrawalDigest = sha256(txHash ‖ exitMessageHash)`.
    Source: `signer.ts:752-755`. -/
opaque withdrawal_digest : TxHash → Hash → Hash

/-- `ExitFinalDigest = sha256(0x02 ‖ archiveRoot ‖ withdrawalDigest ‖ messageHash)`.
    Source: `yarn-project/end-to-end-oxide/src/tee/oxide/digest.ts:46-57`. -/
opaque exit_final_digest : MRoot → Hash → Hash → Hash

/-- `ForcedExitDigest = sha256(0x03 ‖ archiveRoot ‖ amount ‖ recipient ‖ ν₀..ν_n)`.
    Source: `digest.ts:59-65`. -/
opaque forced_exit_digest : MRoot → Nat → EthAddr → List Nullifier → Hash

/-- A spendable note. The `signature` field is part of the struct
    (delivered with the note) but NOT an input to `compute_note_hash`
    (FORMAL_SPEC §11). Source:
    `noir-projects/asserted_token_contract/src/asserted_note.nr:24-35`. -/
structure AssertedNote where
  amount : Nat
  owner : AztecAddr
  randomness : Field
  signature : GrumpkinSig
deriving Inhabited

/-- An L2→L1 exit message preimage (`withdraw(address,uint256)`). -/
structure ExitMsg where
  recipient : EthAddr
  amount : Nat
  message_hash : Hash
deriving Inhabited

------------------------------------------------------------------------------
-- ## §1 State
------------------------------------------------------------------------------

/-- L1 → L2 inbox message, content-hash-bound to `recipient_hash` and
    `amount`. -/
structure L1L2Msg where
  msg_hash : Hash
  amount : Nat
  recipient_hash : Field
  leaf_index : Nat
deriving Inhabited, DecidableEq

/-- Snapshot captured atomically by `TEEPortal.freeze()`. Once `Some`,
    `T_freeze` is irreversible and the regular `T_l1withdraw` path is
    disabled. Source: `TEEPortal.sol:301`. -/
structure FrozenSnap where
  checkpoint_number : Nat
  epoch_number : Nat
  archive_root : Field
  epoch_out_hash : Field
deriving Inhabited

/-- Caps state — orthogonal to safety (bounds liveness, not solvency). -/
structure CapsState where
  per_tx_limit : Nat
  global_limit : Nat
  rate_limit : Nat
deriving Inhabited

/-- Tx effects derived deterministically from `kpi` by the committee. -/
structure TxEffects where
  block_hash : BlockHash
  /-- nullifiers emitted in this tx (uniqueness enforced by the committee). -/
  nullifiers : List Nullifier
  /-- siloed note hashes emitted in this tx. -/
  notes : List Field
  /-- L2→L1 exit message hashes emitted in this tx. -/
  l2_to_l1_msgs : List Hash
deriving Inhabited

/-- The on-L1 portal contract storage. Mirrors `TEEPortal.sol`. -/
structure PortalState where
  /-- Σ deposits − Σ releases. -/
  locked : Nat
  /-- `$isWithdrawalSpent`: `ExitFinalDigest`s already consumed. The
      replay set for `T_l1withdraw`. -/
  withdrawals_spent : Hash → Bool
  /-- L1 outbox per-leaf consumption tracker. Used redundantly by
      `T_l1withdraw` and as the *primary* replay barrier for
      `T_recover_msg`. -/
  consumed_outbox : Nat × Nat → Bool
  /-- `$teeBindings`: ECDSA addr ↦ paired Grumpkin `(x, y)`. The pair is
      bound at the L1 inbox content hash (`TEEPortal.sol::addTee` plus
      `AssertedTokenContract::consume_signer_registration`). -/
  tee_bindings : EthAddr → Option (Field × Field)
  /-- `ROLLUP_VERSION` immutable; migration boundary. -/
  rollup_version : Nat
  /-- `$l2Bridge`: paired AssertedToken contract address. -/
  l2_bridge : Field
  /-- `$initialized`: one-shot init flag. -/
  initialized : Bool
  /-- `Caps.sol` — orthogonal to safety. -/
  caps : CapsState
  /-- `$frozen` + four snapshot fields; irreversible once `Some`. -/
  freeze : Option FrozenSnap
  /-- `$isForcedExitNullifierSpent`: replay set for `T_recover_notes`. -/
  forced_exit_nullifiers_spent : Field → Bool

/-- The committee-guaranteed slice of L2 state. -/
structure L2Trusted where
  /-- only writable from L1. -/
  l1_to_l2_msgs : L1L2Msg → Bool
  /-- only writable from public AVM; carries `approved_signers`. -/
  public_data : Nat → Field
  /-- committee-built. -/
  archive : List BlockHash
  /-- proven subset of `archive` (the rollup's proven checkpoints). -/
  proven_archive : MRoot → Bool
  /-- write-anywhere; dedup'd by the committee. -/
  nullifiers : Nullifier → Bool
  /-- derived from `kpi` via committee-enforced rules. -/
  tx_effects : TxHash → TxEffects

structure GlobalState where
  portal : PortalState
  l2 : L2Trusted

/-- §1 State ancestry (`s' ⊑ s`).

    Structural-inclusion relation under which every monotone slice of
    `s'` is contained in `s`'s. By (A4) plus committee-enforced
    monotonicity (C1) and the write-once-true semantics of the
    `approved_signers` and `tee_bindings` registries, `s' ⊑ s` iff
    there exists a sequence of honest transitions taking `s'` to `s`.
    We capture this *structurally* — not via trace position — so
    reasoning is local on the pair `(s', s)`.

    Consequence used downstream: if `s' ⊑ s` and `β ∈ s'.l2.archive`,
    then `β ∈ s.l2.archive` and any Merkle-membership proof against
    `s'.l2.archive` survives in `s` (A4). -/
def StateAncestor (s' s : GlobalState) : Prop :=
  -- Archive: prefix (append-only — A4)
  s'.l2.archive <+: s.l2.archive ∧
  -- Proven archive: subset
  (∀ r, s'.l2.proven_archive r = true → s.l2.proven_archive r = true) ∧
  -- L1L2Msgs: subset (committee-enforced append-only)
  (∀ m, s'.l2.l1_to_l2_msgs m = true → s.l2.l1_to_l2_msgs m = true) ∧
  -- Nullifiers: subset (committee-enforced append-only with dedup; C1)
  (∀ ν, s'.l2.nullifiers ν = true → s.l2.nullifiers ν = true) ∧
  -- TEE bindings: subset (only T_register_pk extends them; entries persist)
  (∀ a, s'.portal.tee_bindings a ≠ none →
        s'.portal.tee_bindings a = s.portal.tee_bindings a) ∧
  -- Replay sets: monotone
  (∀ d, s'.portal.withdrawals_spent d = true → s.portal.withdrawals_spent d = true) ∧
  (∀ ν, s'.portal.forced_exit_nullifiers_spent ν = true →
        s.portal.forced_exit_nullifiers_spent ν = true)

@[inherit_doc StateAncestor]
infix:50 " ⊑ " => StateAncestor

/-- Reflexivity of `⊑`. -/
theorem StateAncestor.refl : ∀ s : GlobalState, s ⊑ s := by
  intro s
  refine ⟨List.prefix_rfl, ?_, ?_, ?_, ?_, ?_, ?_⟩
  · intro _ h; exact h
  · intro _ h; exact h
  · intro _ h; exact h
  · intro _ _; rfl
  · intro _ h; exact h
  · intro _ h; exact h

/-- Transitivity of `⊑`. -/
theorem StateAncestor.trans : ∀ s₁ s₂ s₃ : GlobalState,
    s₁ ⊑ s₂ → s₂ ⊑ s₃ → s₁ ⊑ s₃ := by
  intro s₁ s₂ s₃ h₁₂ h₂₃
  obtain ⟨ha₁, hp₁, hm₁, hn₁, ht₁, hw₁, hf₁⟩ := h₁₂
  obtain ⟨ha₂, hp₂, hm₂, hn₂, ht₂, hw₂, hf₂⟩ := h₂₃
  refine ⟨?_, ?_, ?_, ?_, ?_, ?_, ?_⟩
  · exact ha₁.trans ha₂
  · intro r h; exact hp₂ r (hp₁ r h)
  · intro m h; exact hm₂ m (hm₁ m h)
  · intro ν h; exact hn₂ ν (hn₁ ν h)
  · intro a h
    have h' := ht₁ a h
    have hne : s₂.portal.tee_bindings a ≠ none := by
      rw [← h']; exact h
    exact h'.trans (ht₂ a hne)
  · intro d h; exact hw₂ d (hw₁ d h)
  · intro ν h; exact hf₂ ν (hf₁ ν h)

------------------------------------------------------------------------------
-- ## §6 Validation predicates (skeleton, one level shy of full expansion)
------------------------------------------------------------------------------

/-- Inputs to `e_sign_note` for a transfer or burn step. Mirrors
    `signer.ts::TokenOperation`. -/
structure SpendInputs where
  input_notes : List AssertedNote
  /-- per-note creation effects (one entry per `input_notes` item). -/
  creation_effects : List TxEffects
  anchor : BlockHash
  addr_preimage : Bytes
  nsk : Bytes
deriving Inhabited

/-- Inputs to `e_sign_claim` for a deposit-claim step. -/
structure ClaimInputs where
  l1_msg : L1L2Msg
  secret : Bytes
  recipient : AztecAddr
  amount : Nat
  anchor : BlockHash
  membership : MPath
  required_nullifier : Nullifier
deriving Inhabited

/-- Atomic predicates that compose `EnclaveSpendValid`. Each one matches
    a bullet of FORMAL_SPEC §6. The bodies stay opaque — to be filled in
    incrementally without re-doing higher proofs. -/
opaque addr_preimage_ok : Bytes → AztecAddr → Prop
opaque nsk_ok : Bytes → Bytes → Prop
opaque ancestor_effects_proof_ok : TxEffects → BlockHash → L2Trusted → Prop
opaque siloed_unique_match : TxEffects → AssertedNote → Prop
opaque has_log_tee_notes : TxEffects → Field → Prop
opaque has_log_required_nullifiers : TxEffects → List Nullifier → Prop
opaque has_log_metadata : TxEffects → (Field × Field) → BlockHash → Prop
opaque has_log_exit_message_hashes : TxEffects → List Hash → Prop
opaque ancestor_chain : BlockHash → BlockHash → L2Trusted → Prop

/-- The §12 S-1 load-bearing predicate: the signer's Grumpkin pubkey is
    in `approved_signers` at the operation's anchor block (the spend's
    `sp.anchor`), verified via Merkle proof against
    `BlockHeader.state.partial.publicDataTree.root` of that anchor.

    Per DESIGN.md:158 — *"a membership proof `noteSignerPublicKey` →
    `publicDataTreeRoot` → current `anchorBlockHash`"* — the predicate
    is rooted at the **operation's** anchor, not at the prior
    `metadata.anchor_block_hash` and not at the PXE head.

    Today the implementation reads at the PXE head:
    `signer.ts:508` and `signer.ts:732` carry
    `TODO: validate that the signer is registered on L1` (skip the
    check entirely); `validation.nr::validate_signer_registration`
    reads via `UtilityContext::new()` rather than via a Merkle proof
    at `operation.anchor_block_hash`. PXE head is forward of the
    operation anchor, so retroactive registrations pass the impl
    check but fail the spec-correct check. -/
opaque enclave_pk_registered_at : (Field × Field) → BlockHash → L2Trusted → Prop

/-- Monotonicity of `enclave_pk_registered_at` along `⊑`. The registry
    is a write-once-true projection of `public_data` at slot
    `APPROVED_SIGNERS_SLOT` (see §11); once a `(pkX, pkY)` pair is in
    the slot at any block, every later block sees it too. The
    Merkle-proof body for the registered-at predicate is opaque, so we
    state monotonicity as an axiom; once expanded, it discharges from
    `consume_signer_registration` only ever writing `true` and (A4). -/
axiom enclave_pk_registered_monotone :
  ∀ (s' s : GlobalState) (pk : Field × Field) (anc : BlockHash),
    s' ⊑ s →
    enclave_pk_registered_at pk anc s'.l2 →
    enclave_pk_registered_at pk anc s.l2

/-- Reconstruct the TEE-signed Poseidon2 preimage from a note's bound
    attestation, in the NOTE domain. -/
opaque tee_signed_data_for_note : AssertedNote → TeeSignedData

/-- The Grumpkin signer pubkey embedded in the note's attestation
    (carried via the `oxideTeeMetadata` log on the creation tx). -/
opaque note_signer : AssertedNote → Field × Field

/-- The metadata anchor block hash bound into the note's attestation. -/
opaque note_anchor : AssertedNote → BlockHash

/-- `sha256_to_field(DOMAIN_MAGIC ‖ chainId ‖ portal ‖ stealth_tag)`,
    where `stealth_tag = sha256_to_field(secret ‖ recipient)`. The
    stealth-address recipient identity (FORMAL_SPEC §11). -/
opaque stealth_recipient_hash : Bytes → AztecAddr → EthAddr → Nat → Field

/-- Compute the L1L2 message nullifier — the per-deposit replay barrier.
    Source: `signer.ts:422`; `TEEPortal.sol::CONSTANT_SECRET_HASH`. -/
opaque nullifier_for_l1_msg : L1L2Msg → Field → Nullifier

/-- A note's siloed nullifier (Aztec stdlib `siloNullifier`). -/
opaque nullifier_of_note : AssertedNote → Nullifier

/-- A note's siloed (token-binding) note hash. -/
opaque silo : AssertedNote → Field

/-- §6 EnclaveNoteValid: the per-note conjuncts of `EnclaveSpendValid`,
    each bound to that note's *creation* tx effects. The
    `enclave_pk_registered_at` check lives in `EnclaveSpendValid` (not
    here), because per DESIGN.md:158 it is verified at the operation's
    anchor — which is `sp.anchor`, not `note_anchor n`. -/
def EnclaveNoteValid (s : GlobalState)
    (n : AssertedNote) (tx : TxEffects) : Prop :=
  ancestor_effects_proof_ok tx (note_anchor n) s.l2 ∧
  siloed_unique_match tx n ∧
  has_log_tee_notes tx (silo n) ∧
  has_log_required_nullifiers tx (tee_signed_data_for_note n).required_nullifiers ∧
  has_log_metadata tx (note_signer n) (note_anchor n) ∧
  verify_grumpkin_schnorr (note_signer n)
                          (poseidon2_serialize (tee_signed_data_for_note n))
                          n.signature

/-- §6 EnclaveSpendValid: per-note checks plus the preamble (address +
    NSK), the ancestor-chain step, and the operation-anchor signer-
    registry check (S-1). -/
def EnclaveSpendValid (s : GlobalState) (sp : SpendInputs) : Prop :=
  sp.creation_effects.length = sp.input_notes.length ∧
  addr_preimage_ok sp.addr_preimage
    ((sp.input_notes.head?.map AssertedNote.owner).getD default) ∧
  nsk_ok sp.nsk sp.addr_preimage ∧
  (∀ p ∈ sp.input_notes.zip sp.creation_effects,
      EnclaveNoteValid s p.fst p.snd) ∧
  (∀ n ∈ sp.input_notes, ancestor_chain (note_anchor n) sp.anchor s.l2) ∧
  -- S-1: each note's signer must be in `approved_signers` at the
  -- operation's anchor (DESIGN.md:158).
  (∀ n ∈ sp.input_notes, enclave_pk_registered_at (note_signer n) sp.anchor s.l2)

/-- §6 Operation context. Aggregates the operation-level state the TEE
    sees at sign-time: the per-input spends (`spend`, multi-input via
    `SpendInputs`), the deposits being claimed, the new notes being
    created, the optional exits, and the current Grumpkin signer plus
    its per-exit signatures. Field naming is disjoint from `SpendInputs`'s
    `creation_effects` so the per-spend and op-level scopes never
    collide (FORMAL_SPEC §6 §3.2). -/
structure OperationContext where
  spend : SpendInputs                  -- per-input spends + op anchor
  deposits : List ClaimInputs          -- deposits claimed in this op
  created : List AssertedNote          -- created notes (subject to NOTE attestations)
  exits : List ExitMsg                 -- L2→L1 exits emitted
  signer : Field × Field               -- this op's TEE Grumpkin pubkey
  exit_sigs : List GrumpkinSig         -- one per exit (paired)
deriving Inhabited

/-- The canonical `TeeSignedData{EXIT, ...}` Schnorr check for an exit
    attestation: built from the op's anchor, token address, exit message
    hash, the union of input + deposit nullifiers (in `required_nullifiers`),
    and `silo(c)` for each created note (in `tee_notes`). Body opaque;
    discharges to `verify_grumpkin_schnorr` over the canonical preimage
    once `poseidon2_serialize` is unfolded. -/
opaque tee_sign_exit_ok :
  /- op anchor -/ BlockHash →
  /- token address -/ Field →
  /- exit msg hash -/ Hash →
  /- required nullifiers (inputs ∪ deposits) -/ List Nullifier →
  /- tee notes (created note silos) -/ List Field →
  /- exit msg hashes set -/ List Hash →
  /- signer pubkey -/ Field × Field →
  /- exit signature -/ GrumpkinSig →
  Prop

/-- §6 EnclaveExitValid (rewritten over `OperationContext`):

    1. every input spend is valid (`EnclaveSpendValid`);
    2. value conservation `Σ inputs + Σ deposits = Σ created + exit`;
    3. the EXIT-domain Grumpkin-Schnorr signature `op.exit_sig` is bound
       to the canonical TeeSignedData{EXIT, ...} preimage;
    4. the op's signer pubkey is in `approved_signers` at `op.spend.anchor`
       (DESIGN.md:158 — same load-bearing check as `EnclaveSpendValid`).

    The forward binding `exit.message_hash ∈ <new tx>.l2_to_l1_msgs` is
    *not* enforced here (the new tx's effects do not exist at sign
    time). Discharged at Step 2 by `EnclaveFinalValid.exit_message_in`,
    and for downstream-spend safety by per-spend
    `has_log_exit_message_hashes` inside `EnclaveSpendValid`. -/
def EnclaveExitValid (s : GlobalState) (op : OperationContext)
    (exit : ExitMsg) (exit_sig : GrumpkinSig) : Prop :=
  EnclaveSpendValid s op.spend ∧
  op.spend.input_notes.foldl (fun acc n => acc + n.amount) 0 +
    op.deposits.foldl (fun acc d => acc + d.amount) 0 =
    op.created.foldl (fun acc n => acc + n.amount) 0 + exit.amount ∧
  tee_sign_exit_ok
    op.spend.anchor
    s.portal.l2_bridge
    exit.message_hash
    (op.spend.input_notes.map nullifier_of_note ++
       op.deposits.map ClaimInputs.required_nullifier)
    (op.created.map silo)
    (op.exits.map ExitMsg.message_hash)
    op.signer
    exit_sig ∧
  enclave_pk_registered_at op.signer op.spend.anchor s.l2

/-- §6 EnclaveFinalValid (L1 ECDSA cosig over a proven archive).

    Decomposed (FORMAL_SPEC §6 §3.1) into named atoms so the L5 lemma
    can cite each one. The Step-1 enclave's pubkey must be registered
    at `archive_root` (DESIGN.md:244), not merely at the operation
    anchor — this is the analogue of the spend-side registry check,
    re-anchored at archive-root for the final step. -/
structure FinalCtx where
  archive_root : MRoot
  exit_message_hash : Hash
  tx_hash : TxHash
  /-- The Step-1 (Grumpkin) attestation's metadata-anchor block hash. -/
  exit_metadata_anchor : BlockHash
  /-- The Step-1 enclave's Grumpkin pubkey (recovered from the metadata log). -/
  exit_metadata_signer : Field × Field
  /-- The Step-1 Grumpkin signature being chained from. -/
  exit_sig : GrumpkinSig
  /-- The Step-2 ECDSA signer's L1 address. -/
  signer_addr : EthAddr
  /-- The Step-2 ECDSA signature. -/
  ecdsa_sig : EcdsaSig
deriving Inhabited

/-- The block hash `β` belongs to the L2 archive at archive root `r`.
    Opaque; expands to a Merkle proof of `β`'s leaf in the archive-tree
    rooted at `r`. -/
opaque archive_contains_block : BlockHash → MRoot → Prop

/-- The public-data root projection from an archive root. Opaque; in
    the impl, this is the `BlockHeader.state.partial.publicDataTree.root`
    of whichever block's archive matches `r`. Used to pin the
    `enclave_pk_registered_at` check at `r`. -/
opaque public_data_root_of : MRoot → BlockHash

/-- The Step-1 EXIT-domain Grumpkin-Schnorr check at the final-step
    level: same canonical preimage as `tee_sign_exit_ok`, but read off
    the chained metadata. Opaque; discharges from
    `verify_grumpkin_schnorr` once expanded. -/
opaque tee_sign_exit_chained_ok :
  /- archive root -/ MRoot →
  /- exit msg hash -/ Hash →
  /- step-1 metadata anchor -/ BlockHash →
  /- step-1 metadata signer -/ Field × Field →
  /- step-1 exit sig -/ GrumpkinSig →
  Prop

def EnclaveFinalValid (s : GlobalState) (ctx : FinalCtx) : Prop :=
  -- The archive root is proven on L1.
  s.l2.proven_archive ctx.archive_root = true ∧
  -- Step-1 metadata anchor is in the archive (Merkle proof against archive_root).
  archive_contains_block ctx.exit_metadata_anchor ctx.archive_root ∧
  -- Step-1 EXIT-domain Grumpkin-Schnorr is well-formed and chained to archive_root.
  tee_sign_exit_chained_ok ctx.archive_root ctx.exit_message_hash
                           ctx.exit_metadata_anchor ctx.exit_metadata_signer
                           ctx.exit_sig ∧
  -- DESIGN.md:244 — Step-1 enclave's pubkey is in `approved_signers` at
  -- the archive_root's public-data root (not merely at `ctx.exit_metadata_anchor`).
  enclave_pk_registered_at ctx.exit_metadata_signer
                           (public_data_root_of ctx.archive_root)
                           s.l2 ∧
  -- Step-2 ECDSA: signature verifies over `ExitFinalDigest`, signer is
  -- in the L1 binding registry.
  verify_ecdsa ctx.signer_addr
               (exit_final_digest ctx.archive_root
                                  (withdrawal_digest ctx.tx_hash ctx.exit_message_hash)
                                  ctx.exit_message_hash)
               ctx.ecdsa_sig ∧
  s.portal.tee_bindings ctx.signer_addr ≠ none

/-- Inputs to `e_sign_forced` for a post-freeze forced-exit step. -/
structure ForcedExitInputs where
  spend : SpendInputs
  amount : Nat
  recipient : EthAddr
  nullifiers : List Nullifier
  freeze : FrozenSnap
deriving Inhabited

/-- The L2 archive-root associated with a block's archive position. Opaque
    coercion bridging `BlockHash` and the `Field`-typed archive root used
    in `FrozenSnap.archive_root` and the `ForcedExitDigest` preimage. -/
opaque anchor_archive_root : BlockHash → Field

/-- The (frozen-archive) nullifier set against which `T_recover_notes`
    must show non-inclusion. Modelled opaquely; the Noir verifier's
    public-input contract is the load-bearing semantics. -/
opaque frozen_nullifiers : FrozenSnap → Nullifier → Bool

/-- §6 EnclaveForcedExitValid: per-spend validity, value conservation
    against `amount`, and the **S-2** binding that the operation's anchor
    is exactly the freeze's archive anchor.

    Without this binding, the TEE's non-inclusion preflight runs against
    `operation.anchorBlockHeader.state.partial.nullifierTree.root` while
    the Noir verifier (and the L1 cosig) is over `freeze.archive_root`.
    The two diverge whenever `operation.anchor < freeze.archive_root`,
    leaving room for the cosig to be issued for a nullifier that was
    already nullified between the two roots. The Noir verifier still
    catches the bad case under the standard public-input contract, but
    the spec / proof requires the binding explicit so L6's cross-path
    disjointness goes through against this code path. -/
def EnclaveForcedExitValid (s : GlobalState) (fe : ForcedExitInputs) : Prop :=
  EnclaveSpendValid s fe.spend ∧
  -- S-2: operation anchor's archive root = freeze.archive_root.
  anchor_archive_root fe.spend.anchor = fe.freeze.archive_root ∧
  -- value conservation: Σ in.amount = amount
  fe.spend.input_notes.foldl (fun acc n => acc + n.amount) 0 = fe.amount ∧
  -- non-inclusion of each provided nullifier in the frozen archive's
  -- nullifier tree (the Noir verifier's load-bearing claim).
  (∀ ν ∈ fe.nullifiers, frozen_nullifiers fe.freeze ν = false)

/-- §6 EnclaveClaimValid: the deposit-claim attestation. The TEE recomputes
    the inbox `messageHash` from `(secret, recipient, portal, chainId, amount,
    leafIndex)` via `getClaimContentHash(stealth_recipient_hash(...), amount)`
    (FORMAL_SPEC §11), and folds the message nullifier into
    `requiredNullifiers`. -/
def EnclaveClaimValid (s : GlobalState) (ci : ClaimInputs) : Prop :=
  ci.l1_msg.amount = ci.amount ∧
  ci.required_nullifier = nullifier_for_l1_msg ci.l1_msg s.portal.l2_bridge ∧
  -- inbox membership against the anchor's L1L2 message tree (opaque)
  merkle_in ci.l1_msg.recipient_hash
            ⟨ci.l1_msg.leaf_index⟩  -- placeholder: model the anchor's L1L2 root opaquely
            ci.membership

------------------------------------------------------------------------------
-- ## §7 Legit (inductive)
--
-- A note `n` is **legit at state s** iff it can be traced through valid
-- enclave attestations back to an L1 deposit message that has been
-- honestly consumed on L2. The induction has two arms:
--
--   `claim` — base case (no input notes): the note is minted directly
--            from a deposit `m ∈ s.l2.l1_to_l2_msgs` with matching
--            amount and stealth-tag.
--
--   `spend` — inductive step: ≥ 1 input note (each itself `Legit s'`
--            for some ancestor `s' ⊑ s`), optional deposits (in
--            `s.l2.l1_to_l2_msgs`), conservation, all input/deposit
--            nullifiers in `s.l2.nullifiers`, signed via `e_sign_note`.
--
-- The spend arm uses an *ancestor state* `s' ⊑ s` (§1) explicitly:
-- this is what makes `Legit.monotone` go through, since `Legit s' n`
-- can be lifted to `Legit s n` (under monotonicity of the slices that
-- `Legit` reads). See FORMAL_SPEC §7.
------------------------------------------------------------------------------

inductive Legit : GlobalState → AssertedNote → Prop where
  /-- (claim) base case: 1 inbox message → 1 minted note. -/
  | claim (s : GlobalState) (n : AssertedNote) (m : L1L2Msg) (secret : Bytes)
          (h_msg : s.l2.l1_to_l2_msgs m = true)
          (h_amt : m.amount = n.amount)
          (h_null : s.l2.nullifiers (nullifier_for_l1_msg m s.portal.l2_bridge) = true)
          (h_stealth :
              -- m's recipient_hash is the stealth-tag of (secret, n.owner)
              -- bound to this rollup's portal/chainId. The portal/chainId
              -- pair is recovered from `s.portal` (l2_bridge / rollup_version
              -- + the L1 portal address embedded in the L2 contract storage).
              ∃ portal chainId,
                m.recipient_hash =
                  stealth_recipient_hash secret n.owner portal chainId)
          (h_claim : ∃ ci : ClaimInputs,
                      EnclaveClaimValid s ci ∧
                      ci.l1_msg = m ∧
                      ci.required_nullifier =
                        nullifier_for_l1_msg m s.portal.l2_bridge ∧
                      ci.amount = n.amount ∧
                      -- the canonical NOTE-domain TeeSignedData for `n`
                      -- includes the claim nullifier in `required_nullifiers`
                      -- and `silo n` in `tee_notes`.
                      ci.required_nullifier ∈
                        (tee_signed_data_for_note n).required_nullifiers ∧
                      silo n ∈ (tee_signed_data_for_note n).tee_notes)
          : Legit s n

  /-- (spend) inductive step: ≥ 1 input note, optionally with deposits,
      with conservation and a NOTE-domain attestation binding `silo n`
      and the input/deposit nullifiers. -/
  | spend (s s' : GlobalState) (h_anc : s' ⊑ s)
          (n : AssertedNote)
          (inputs : List AssertedNote) (deposits : List L1L2Msg)
          (h_inputs_nonempty : inputs ≠ [])
          (h_inputs_legit : ∀ n' ∈ inputs, Legit s' n')
          (h_inputs_nulled : ∀ n' ∈ inputs,
                              s.l2.nullifiers (nullifier_of_note n') = true)
          (h_deposits_l1 : ∀ d ∈ deposits, s.l2.l1_to_l2_msgs d = true)
          (h_deposits_nulled : ∀ d ∈ deposits,
                                 s.l2.nullifiers
                                   (nullifier_for_l1_msg d s.portal.l2_bridge) = true)
          (h_sig : ∃ sp : SpendInputs,
                    sp.input_notes = inputs ∧
                    EnclaveSpendValid s sp ∧
                    -- All input nullifiers in required_nullifiers of n's NOTE preimage:
                    (∀ n' ∈ inputs,
                       nullifier_of_note n' ∈
                         (tee_signed_data_for_note n).required_nullifiers) ∧
                    -- All deposit nullifiers in required_nullifiers of n's NOTE preimage:
                    (∀ d ∈ deposits,
                       nullifier_for_l1_msg d s.portal.l2_bridge ∈
                         (tee_signed_data_for_note n).required_nullifiers) ∧
                    -- n's silo'd hash bound in tee_notes:
                    silo n ∈ (tee_signed_data_for_note n).tee_notes)
          : Legit s n

/-- An exit message is **legit at state s** iff it is the exit arm of a
    successful `e_sign_exit` whose input notes are all `Legit s'` for
    some ancestor state `s' ⊑ s`, with conservation and a valid
    `EnclaveExitValid`. Body opaque for now; full inductive structure
    mirrors `Legit.spend` and threads through `EnclaveExitValid`. -/
opaque LegitExit : GlobalState → ExitMsg → Prop

------------------------------------------------------------------------------
-- ## §5 Honest transitions (L1-side, modeled at the level relevant to
--    L8 / L6). The transitions below capture only the replay-protection
--    fragments of each operation; the cosig / outbox / amount checks are
--    orthogonal to the lemmas they discharge.
------------------------------------------------------------------------------

/-- The replay-protection fragment of `T_l1withdraw`. Records the
    `ExitFinalDigest` as spent. Source: `TEEPortal.sol::withdraw` (line
    280-296). -/
def withdrawL1 (s : PortalState) (digest : Hash) : Option PortalState :=
  if s.withdrawals_spent digest then
    none
  else
    some { s with withdrawals_spent := fun d =>
      if d = digest then true else s.withdrawals_spent d }

/-- The replay-protection fragment of `T_recover_notes`. Each provided
    nullifier is rejected if already spent, otherwise recorded.
    Source: `TEEPortal.sol::withdrawFrozenNotes` (line 331). -/
def recoverNotes (s : PortalState) (nulls : List Field) : Option PortalState :=
  if nulls.any s.forced_exit_nullifiers_spent then
    none
  else
    some { s with forced_exit_nullifiers_spent := fun ν =>
      if ν ∈ nulls then true else s.forced_exit_nullifiers_spent ν }

/-- The outbox-replay fragment of `T_recover_msg`. Marks `(epoch, leafIndex)`
    consumed. Source: `TEEPortal.sol::withdrawPendingMessage` (line 373). -/
def recoverMsg (s : PortalState) (epoch leafIdx : Nat) : Option PortalState :=
  if s.consumed_outbox (epoch, leafIdx) then
    none
  else
    some { s with consumed_outbox := fun p =>
      if p = (epoch, leafIdx) then true else s.consumed_outbox p }

/-- T_freeze: snapshot the rollup's last proven state and disable normal
    withdraws. Irreversible. Source: `TEEPortal.sol::freeze` (line 301). -/
def freezePortal (s : PortalState) (snap : FrozenSnap) : Option PortalState :=
  match s.freeze with
  | some _ => none
  | none => some { s with freeze := some snap }

------------------------------------------------------------------------------
-- ## §9 L8 — replay-set monotonicity
--
-- Two parallel arguments: one for `withdrawals_spent` (T_l1withdraw),
-- one for `forced_exit_nullifiers_spent` (T_recover_notes). The proofs
-- mirror the v0 pattern.
------------------------------------------------------------------------------

/-- L8a: a successful `withdrawL1` step records the digest as spent. -/
theorem L8a_records_withdrawal :
    ∀ s s' digest, withdrawL1 s digest = some s' →
      s'.withdrawals_spent digest = true := by
  intros s s' digest h
  unfold withdrawL1 at h
  by_cases hSpent : s.withdrawals_spent digest = true
  · simp [hSpent] at h
  · simp [hSpent] at h
    rw [← h]
    simp

/-- L8a: a digest already in `withdrawals_spent` cannot be re-withdrawn. -/
theorem L8a_replay_rejected :
    ∀ s digest, s.withdrawals_spent digest = true →
      withdrawL1 s digest = none := by
  intros s digest h
  unfold withdrawL1
  simp [h]

/-- L8a: no two successful `withdrawL1` calls share a digest. -/
theorem L8a_no_double_withdraw :
    ∀ s s' s'' digest,
      withdrawL1 s digest = some s' →
      withdrawL1 s' digest = some s'' → False := by
  intros s s' s'' digest h₁ h₂
  have hSpent : s'.withdrawals_spent digest = true :=
    L8a_records_withdrawal s s' digest h₁
  have hNone : withdrawL1 s' digest = none :=
    L8a_replay_rejected s' digest hSpent
  rw [hNone] at h₂
  exact Option.noConfusion h₂

/-- Helper: `List.any` is `true` iff some element satisfies the predicate. -/
private theorem any_eq_true_iff_exists {α : Type _}
    (p : α → Bool) (xs : List α) :
    xs.any p = true ↔ ∃ x ∈ xs, p x = true := by
  induction xs with
  | nil => simp
  | cons x xs ih =>
    simp [List.any, ih]

/-- L8b: a successful `recoverNotes` step records every supplied nullifier. -/
theorem L8b_records_forced_exit :
    ∀ s s' nulls, recoverNotes s nulls = some s' →
      ∀ ν ∈ nulls, s'.forced_exit_nullifiers_spent ν = true := by
  intros s s' nulls h ν hν
  unfold recoverNotes at h
  by_cases hAny : nulls.any s.forced_exit_nullifiers_spent = true
  · simp [hAny] at h
  · simp [hAny] at h
    rw [← h]
    simp [hν]

/-- L8b: if any supplied nullifier is already spent, `recoverNotes` rejects. -/
theorem L8b_replay_rejected :
    ∀ s nulls,
      (∃ ν ∈ nulls, s.forced_exit_nullifiers_spent ν = true) →
      recoverNotes s nulls = none := by
  intros s nulls hExists
  unfold recoverNotes
  have : nulls.any s.forced_exit_nullifiers_spent = true := by
    rw [any_eq_true_iff_exists]; exact hExists
  simp [this]

/-- L8b: a nullifier consumed by a successful `recoverNotes` cannot be
    consumed again by any subsequent `recoverNotes` that includes it. -/
theorem L8b_no_double_forced_exit :
    ∀ s s' s'' nulls₁ nulls₂ ν,
      ν ∈ nulls₁ →
      ν ∈ nulls₂ →
      recoverNotes s nulls₁ = some s' →
      recoverNotes s' nulls₂ = some s'' → False := by
  intros s s' s'' nulls₁ nulls₂ ν hν₁ hν₂ h₁ h₂
  have hSpent : s'.forced_exit_nullifiers_spent ν = true :=
    L8b_records_forced_exit s s' nulls₁ h₁ ν hν₁
  have hNone : recoverNotes s' nulls₂ = none :=
    L8b_replay_rejected s' nulls₂ ⟨ν, hν₂, hSpent⟩
  rw [hNone] at h₂
  exact Option.noConfusion h₂

------------------------------------------------------------------------------
-- ## §9 L3 — cross-tx replay via `req_nulls`
------------------------------------------------------------------------------

/-- Committee uniqueness: the same nullifier cannot appear in two distinct
    tx effects in the trusted L2 state. This is (C1) from §2 of the spec,
    enforced by the rollup state-transition function. -/
axiom committee_nullifier_uniqueness :
  ∀ (l2 : L2Trusted) (txh₁ txh₂ : TxHash) (ν : Nullifier),
    txh₁ ≠ txh₂ →
    ν ∈ (l2.tx_effects txh₁).nullifiers →
    ν ∈ (l2.tx_effects txh₂).nullifiers → False

/-- L3: if a note's attestation requires a non-empty nullifier set `R`, no
    two distinct tx effects can each contain all of `R`. -/
theorem L3_req_nulls_unique_tx :
    ∀ (l2 : L2Trusted) (R : List Nullifier) (txh₁ txh₂ : TxHash),
      txh₁ ≠ txh₂ →
      (∃ ν ∈ R, True) →
      (∀ ν ∈ R, ν ∈ (l2.tx_effects txh₁).nullifiers) →
      (∀ ν ∈ R, ν ∈ (l2.tx_effects txh₂).nullifiers) →
      False := by
  intros l2 R txh₁ txh₂ hNeq hNonempty hSub₁ hSub₂
  obtain ⟨ν, hνR, _⟩ := hNonempty
  exact committee_nullifier_uniqueness l2 txh₁ txh₂ ν hNeq (hSub₁ ν hνR) (hSub₂ ν hνR)

------------------------------------------------------------------------------
-- ## §9 L6 — recovery monotonicity (`T_recover_msg` outbox slice)
--
-- Mirrors L8a/L8b for the third replay set: `consumed_outbox`. The
-- cross-path disjointness — that a balance recoverable through
-- `T_recover_msg` is *not* recoverable through `T_recover_notes` — is
-- the harder half and depends on the frozen-archive nullifier-tree
-- model. Stated below as `sorry`.
------------------------------------------------------------------------------

/-- L6a: a successful `recoverMsg` step records the outbox leaf. -/
theorem L6a_records_outbox :
    ∀ s s' epoch leafIdx,
      recoverMsg s epoch leafIdx = some s' →
      s'.consumed_outbox (epoch, leafIdx) = true := by
  intros s s' epoch leafIdx h
  unfold recoverMsg at h
  by_cases hC : s.consumed_outbox (epoch, leafIdx) = true
  · simp [hC] at h
  · simp [hC] at h
    rw [← h]
    simp

/-- L6a: an already-consumed outbox leaf cannot be re-consumed. -/
theorem L6a_replay_rejected :
    ∀ s epoch leafIdx,
      s.consumed_outbox (epoch, leafIdx) = true →
      recoverMsg s epoch leafIdx = none := by
  intros s epoch leafIdx h
  unfold recoverMsg
  simp [h]

/-- L6a: no two successful `recoverMsg` calls share an outbox leaf. -/
theorem L6a_no_double_consume :
    ∀ s s' s'' epoch leafIdx,
      recoverMsg s epoch leafIdx = some s' →
      recoverMsg s' epoch leafIdx = some s'' → False := by
  intros s s' s'' epoch leafIdx h₁ h₂
  have hC : s'.consumed_outbox (epoch, leafIdx) = true :=
    L6a_records_outbox s s' epoch leafIdx h₁
  have hNone : recoverMsg s' epoch leafIdx = none :=
    L6a_replay_rejected s' epoch leafIdx hC
  rw [hNone] at h₂
  exact Option.noConfusion h₂

/-- L6 cross-path disjointness: a balance recoverable through one path
    is not recoverable through the other. The argument:
      - if `T_recover_msg` succeeds, the source notes' nullifiers were
        consumed on L2 before the freeze, so they sit in the frozen
        archive's nullifier tree (i.e. `frozen_nullifiers snap ν = true`);
      - `T_recover_notes`'s Noir proof must show non-inclusion of those
        nullifiers in the frozen archive — i.e. `frozen_nullifiers snap ν = false`.
    These are mutually exclusive. The full proof requires a faithful
    encoding of the Noir verifier's public-input contract. -/
theorem L6_cross_path_disjoint :
    ∀ (snap : FrozenSnap) (ν : Nullifier),
      -- A nullifier consumed via `T_recover_msg` (i.e. its source note's
      -- nullifier is in the frozen archive) cannot also be claimed via
      -- `T_recover_notes` (which proves non-inclusion):
      frozen_nullifiers snap ν = true →
      frozen_nullifiers snap ν = false →
      False := by
  intros snap ν hIn hOut
  rw [hIn] at hOut
  exact Bool.noConfusion hOut

/-- Discharging the *full* L6 statement (recover_msg + recover_notes
    together exactly cover the post-freeze legitimate balance, with no
    overlap) requires:

      1. modelling the Noir-proof contract for `withdrawFrozenNotes` as
         "if the verifier accepts, every supplied nullifier satisfies
         `frozen_nullifiers snap ν = false`"; and
      2. proving the converse for `withdrawPendingMessage` — a successful
         outbox-consume implies the underlying tx's nullifiers landed in
         the frozen archive's nullifier tree before the freeze boundary.

    Both are achievable but require additional infrastructure. -/
theorem L6_partition : True := trivial  -- placeholder to keep the section live

------------------------------------------------------------------------------
-- ## §9 L1a / L1b — the obligations that ground the safety theorem
--
-- L1 splits into two sub-lemmas mirroring the (claim) / (spend) arms
-- of `Legit` (FORMAL_SPEC §7). Together with `Legit.monotone` along
-- `⊑`, they discharge the bridge between TEE-attestation success and
-- inductively-defined legitimacy.
------------------------------------------------------------------------------

/-- The spec-form Grumpkin-Schnorr signature output, opaque. -/
opaque mockSig : GrumpkinSig

/-- The *spec form* of `e_sign_claim`: returns `some` exactly when
    `EnclaveClaimValid` holds. The implementation refines this. -/
noncomputable def spec_e_sign_claim
    (s : GlobalState) (ci : ClaimInputs) : Option GrumpkinSig :=
  if EnclaveClaimValid s ci then some mockSig else none

/-- The *spec form* of `e_sign_note`: returns `some` exactly when
    `EnclaveSpendValid` holds. The implementation refines this. -/
noncomputable def spec_e_sign_note
    (s : GlobalState) (sp : SpendInputs) : Option GrumpkinSig :=
  if EnclaveSpendValid s sp then some mockSig else none

/-- §7 monotonicity of `Legit` along `⊑`.

    Lifts `Legit s' n` to `Legit s n` when `s' ⊑ s`. Required for L1b's
    inductive step: the input notes have `Legit` witnesses at some
    ancestor `s'`, but the conclusion is at the (later) state `s`.

    Proof outline (structural induction on `Legit`):
      * `Legit.claim` case: the L1L2-msg / nullifier facts at `s'` lift
        via `h_anc.2.2.1` (`l1_to_l2_msgs` monotone) and
        `h_anc.2.2.2.1` (`nullifiers` monotone). Re-emit `Legit.claim`
        at `s`.
      * `Legit.spend` case: the IH gives `Legit s nᵢ` for each input
        from `Legit s' nᵢ` and the chained ancestry `s'' ⊑ s' ⊑ s`
        (transitivity of `⊑`). Nullifier-emission lifts via
        monotonicity. The signature checks (via `EnclaveSpendValid`)
        lift via `enclave_pk_registered_monotone`. Re-emit `Legit.spend`
        at `s` with the same constructor data. -/
theorem Legit.monotone :
    ∀ (s' s : GlobalState) (n : AssertedNote),
      s' ⊑ s → Legit s' n → Legit s n := by
  sorry

/-- L1a (claim base case).

    A successful `e_sign_claim` paired with the matching L1L2-msg and
    nullifier state at `s` makes the minted note `Legit s n`. Discharges
    by applying the `Legit.claim` constructor: `EnclaveClaimValid s ci`
    gives `ci.required_nullifier = nullifier_for_l1_msg ci.l1_msg
    s.portal.l2_bridge` and the inbox-membership, while the caller's
    hypotheses pin the note's amount, stealth-tag, and signature
    binding to `ci`. -/
theorem L1a_claim_legit :
    ∀ (s : GlobalState) (ci : ClaimInputs) (σ : GrumpkinSig),
      spec_e_sign_claim s ci = some σ →
      ∀ (n : AssertedNote) (secret : Bytes),
        n.amount = ci.amount →
        s.l2.l1_to_l2_msgs ci.l1_msg = true →
        s.l2.nullifiers ci.required_nullifier = true →
        ci.required_nullifier ∈ (tee_signed_data_for_note n).required_nullifiers →
        silo n ∈ (tee_signed_data_for_note n).tee_notes →
        (∃ portal chainId,
            ci.l1_msg.recipient_hash =
              stealth_recipient_hash secret n.owner portal chainId) →
        Legit s n := by
  -- spec_e_sign_claim s ci = some _ ⇒ EnclaveClaimValid s ci ⇒
  -- ci.required_nullifier = nullifier_for_l1_msg ci.l1_msg s.portal.l2_bridge.
  -- Combined with the caller's hypotheses on n, apply Legit.claim.
  sorry

/-- L1b (spend inductive step).

    A successful `e_sign_note` over inputs that are `Legit` at an
    ancestor `s' ⊑ s` makes every output note bound in the
    operation's signature `Legit s n`. Discharges by applying the
    `Legit.spend` constructor: `EnclaveSpendValid s sp` is the witness,
    inputs' `Legit s'` witnesses transit via `Legit.monotone`, and the
    caller supplies the bound-in-tee_notes / required_nullifiers
    facts. The deposits list is empty in this base form — multicalls
    that combine claim + transfer extend `deposits` analogously. -/
theorem L1b_spend_legit :
    ∀ (s s' : GlobalState) (sp : SpendInputs) (σ : GrumpkinSig),
      s' ⊑ s →
      spec_e_sign_note s sp = some σ →
      sp.input_notes ≠ [] →
      (∀ n' ∈ sp.input_notes, Legit s' n') →
      (∀ n' ∈ sp.input_notes,
          s.l2.nullifiers (nullifier_of_note n') = true) →
      ∀ (n : AssertedNote),
        (∀ n' ∈ sp.input_notes,
            nullifier_of_note n' ∈
              (tee_signed_data_for_note n).required_nullifiers) →
        silo n ∈ (tee_signed_data_for_note n).tee_notes →
        Legit s n := by
  -- spec_e_sign_note s sp = some _ ⇒ EnclaveSpendValid s sp.
  -- Apply `Legit.spend s s' h_anc n sp.input_notes [] ...` with empty
  -- deposits. The hypotheses align with `Legit.spend`'s arguments.
  sorry

------------------------------------------------------------------------------
-- ## §8 Bridge solvency — the headline theorem
------------------------------------------------------------------------------

/-- A trace of the system: a finite list of states linked by transitions.
    The per-step structure is left implicit — the safety theorem
    quantifies over *all* well-formed traces. -/
opaque WellFormedTrace : List GlobalState → Prop

/-- Sum of legitimate exit-chain releases over a trace (§8 Σ_φ
    deposit_amount). Opaque shorthand. -/
opaque legitReleased : List GlobalState → Nat
opaque actualReleased : List GlobalState → Nat
opaque depositedSum : List GlobalState → Nat

/-- §8 Bridge solvency. Every release across the three release paths
    (`T_l1withdraw`, `T_recover_msg`, `T_recover_notes`) is bounded by
    the sum of honest deposits. Reduces, by induction on trace length,
    to:

      L1a/L1b — every signed note traces back to a deposit (Legit);
      L2      — sync-side `validate_note` ⇒ `Legit` (recipient trust);
      L3      — `req_nulls` cross-tx replay is impossible;
      L4      — `tee_notes`/`exit_message_hashes` ⇒ no within-tx duplication;
      L5      — a successful cosig'd `T_l1withdraw` ⇒ `LegitExit`;
      L6      — `T_recover_msg ∪ T_recover_notes` partitions the
                post-freeze legitimate balance with no overlap;
      L7      — per-user exit-chain containment;
      L8      — both replay sets are monotone.

    Discharged here only as the headline numerical inequality — the
    full statement also asserts existence of an injection φ. -/
theorem bridge_solvency :
    ∀ (τ : List GlobalState),
      WellFormedTrace τ →
      actualReleased τ ≤ depositedSum τ := by
  -- Depends on `L1a_claim_legit` + `L1b_spend_legit` + `Legit.monotone`
  -- plus L5 / L6 / L7 / L8. The L8 / L6a fragments are discharged.
  sorry

------------------------------------------------------------------------------
-- ## §12 Stop point
------------------------------------------------------------------------------

/-!
Spec-internal stop points (load-bearing for the proof). Closing them
in order yields a complete proof of `bridge_solvency`:

  1. **`Legit.monotone` + L1a + L1b.** Constructor lifts plus
     structural induction on `Legit`. The induction reduces to
     monotonicity of `s.l2.l1_to_l2_msgs`, `s.l2.nullifiers`, and
     `enclave_pk_registered_at` along `⊑` — the first two are by
     definition of `⊑`, the third is `enclave_pk_registered_monotone`
     (axiom). Mechanical.

  2. **Atom expansion.** Fill in the bodies of `addr_preimage_ok`,
     `nsk_ok`, `ancestor_effects_proof_ok`, `tee_sign_exit_ok`,
     `tee_sign_exit_chained_ok`, `archive_contains_block`,
     `public_data_root_of`, etc., per FORMAL_SPEC §6 / §11. Each
     reduces to a Merkle-membership / Poseidon2-serialization /
     Schnorr-verify body. Several hours of careful Lean work.

  3. **L5 (cosig ⇒ LegitExit), L7 (per-user containment).** Sketched
     in FORMAL_SPEC §9. Both reduce, given L1a/L1b + `Legit.monotone`,
     to bookkeeping over the inductive `Legit` / `LegitExit`
     structure. L5 chains: `T_l1withdraw` success ⇒
     `EnclaveFinalValid` ⇒ Step-1 EXIT-domain Schnorr ⇒
     `EnclaveExitValid` ⇒ inputs `Legit` ⇒ `LegitExit`.

  4. **L6 cross-path disjointness.** Model the Noir-proof contract
     for `withdrawFrozenNotes` (frozen archive non-inclusion) and
     discharge `L6_partition` from `frozen_nullifiers` semantics.

Implementation-side notes (informational; not load-bearing for the
spec): see FORMAL_SPEC §12 for the current divergences (S-1, S-2, P-1,
F-1, F-2). The spec is the source of truth and the implementation must
catch up — closing those does not change anything in this file.
-/

end Oxide
