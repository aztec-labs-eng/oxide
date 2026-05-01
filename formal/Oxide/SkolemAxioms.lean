import Oxide.PerPathLemmas

/-!
# Structural recovery axioms — burn-tx witness, op-context, frozen-tree binding, pairwise distinctness foundations

A bundle of Skolem axioms + supporting theorems that bridge between
the per-Step world (`EnclaveFinalValid`, `Step.l1withdraw`,
`Step.recover_msg`) and the trace-level disjointness / legitimacy
properties consumed by §8's injection theorem:

* **Burn-tx witness recovery** — from a verified chained Schnorr
  cosig, name a concrete `TxHash` whose committee-derived effects
  carry the matching DA logs (`chained_cosig_burn_tx_witness`,
  `EnclaveFinalValid.burn_tx_witness`).
* **Operation-context recovery** — from the verified cosig, recover
  an `OperationContext` whose structural projections match the
  cosig's preimage (`op_context_from_cosig`,
  `EnclaveFinalValid.operation_context`).
* **Per-state note-legitimacy invariant + `LegitTrace`** —
  `NoteLegitInvariant`, `LegitTrace` inductive, and the structural
  per-step transports (`Step.ancestry`, `Step.tx_effects_preserved`,
  `NoteLegitInvariant.transport`).
* **Frozen-tree binding** — required nullifiers of an anchored burn
  tx are themselves in the frozen-archive nullifier tree
  (`required_nullifier_frozen_at_anchor`,
  `Step.recover_msg_required_nullifiers_frozen`).
* **Pairwise distinctness foundations** — five additional axioms
  (`required_nullifiers_in_nullifiers`,
  `frozen_nullifiers_archive_root_unique`,
  `tee_exit_message_hashes_max_one`,
  `enclave_final_canonical_tx_hash`,
  `tx_effects_monotone_along_ancestor`,
  `archive_contains_block_implies_list_membership`) plus the
  foundational `shared_required_nullifier_same_tx` lemma and the
  cross-path `recover_msg_recover_notes_inputs_disjoint` theorem.
-/

namespace Oxide

open Classical

------------------------------------------------------------------------------
-- ## Burn-tx witness for the chained cosig
--
-- Goal: From `EnclaveFinalValid s ctx`, name a `TxHash txh` whose
-- `s.l2.tx_effects txh` carries DA logs matching the chained Schnorr's
-- existential witnesses (token / req_nulls / tee_notes / exits).
--
-- The chained Schnorr existentially commits to `(token, req_nulls,
-- tee_notes, exits)`. By poseidon2 collision-freeness (A2) plus
-- `grumpkin_schnorr_unforgeable` (A1g), these are uniquely determined
-- by `(metadata_anchor, h_exit, signer, sig)`. The cosig's
-- `metadata_anchor` is in the archive at `archive_root` (via
-- `archive_contains_block`), pinning the operation context to a
-- specific archive position. The TEE's discipline (§6 `EnclaveExitValid`
-- + `EnclaveSpendValid`) only issues such a cosig after running
-- validation against the operation context's burn tx, so the burn
-- tx's `oxideTeeMetadata` / `oxideTeeRequiredNullifiers` /
-- `oxideTeeNotes` / `oxideTeeExitMessageHashes` private logs match
-- the canonical preimage exactly. Committee correctness (C1)–(C5)
-- ensures `kpi → tx_effects` populates these logs faithfully.
--
-- We Skolemize this chain into a single axiom
-- `chained_cosig_burn_tx_witness` rather than expanding the archive
-- model to track block→tx_hashes mappings. Skolem keeps the model
-- compact at the cost of one new axiom that bundles committee
-- correctness with TEE discipline; structural expansion (TODO's
-- alternative) would discharge it from `committee_*` rules but
-- requires modelling per-block tx-list structure (3-5 days vs. 1-2
-- for Skolem.)
--
-- ## Adversarial check — cosig-tx ambiguity)
--
-- The axiom gives **existence** of a burn-tx witness, not uniqueness.
-- Could one chained cosig satisfy two distinct burn txs?
--
-- The two txs would share `tee_required_nullifiers`, `tee_notes`,
-- `tee_exit_message_hashes`, and `tee_metadata` (all pinned by the
-- cosig's preimage via A1g + A2). Distinct txs sharing the same
-- `tee_metadata` log is benign per se — the axiom does not constrain
-- *which* of them is named, but Milestones C / G use the witness to
-- recover the operation context, and uniqueness matters for §8's
-- φ injection.
--
-- Uniqueness reduces to:
--   (i)  the burn tx's `tee_required_nullifiers ⊆ tx.nullifiers`
--        (an implementation invariant enforced by
--        `noir-projects/asserted_token_contract/src/validation.nr::
--         validate_required_nullifiers`); and
--   (ii) `req_nulls ≠ []` for the operation in question.
-- Combined with `committee_nullifier_uniqueness` (C1), (i) + (ii)
-- imply two distinct txs cannot share a non-empty `tee_required_
-- nullifiers` log — the cosig uniquely pins the burn tx.
--
-- **Spec gap elsewhere:** the spec does *not*
-- currently encode invariant (i). `has_log_required_nullifiers`
-- only states `tx.tee_required_nullifiers = rs`, not
-- `rs ⊆ tx.nullifiers`. the pairwise-distinctness proof
-- will need to either:
--   * add an axiom `required_nullifiers_in_nullifiers : ∀ tx ν,
--     ν ∈ tx.tee_required_nullifiers → ν ∈ tx.nullifiers` (cheap
--     Skolem, mirrors `validate_required_nullifiers`); or
--   * expand `EnclaveExitValid` / `EnclaveSpendValid` to require
--     this for the burn tx's creation effects (more structural).
-- This is **not** load-bearing for the existence axiom — existence suffices
-- for the burn-tx-witness extraction. Marking the gap so it doesn't
-- silently propagate.
------------------------------------------------------------------------------

/-- **burn-tx witness for a chained Schnorr cosig.**

    Ties a successful chained Schnorr cosig at `(metadata_anchor, h_exit,
    signer, sig)` to a concrete `TxHash txh` whose committee-derived
    `tx_effects` carry the matching DA logs.

    *Premises:*

      1. `l2.proven_archive archive_root = true` — the cosig is anchored
         at a real archive root, not a forgery.
      2. `archive_contains_block metadata_anchor archive_root` — the
         Step-1 enclave's metadata anchor was a block in that archive.
      3. `tee_sign_exit_ok metadata_anchor token h_exit req_nulls
          tee_notes exits signer sig` — the chained Schnorr verifies
         for these existential witnesses.

    *Conclusion:* there exists `txh : TxHash` such that the four
    `oxideTee*` private logs of `l2.tx_effects txh` match the cosig's
    existential witnesses field-by-field:

      * `tee_metadata = some (signer.1, signer.2, metadata_anchor)`
      * `tee_required_nullifiers = req_nulls`
      * `tee_notes = tee_notes`
      * `tee_exit_message_hashes = exits`

    *Justification:*

      - **A1g** (`grumpkin_schnorr_unforgeable`) — the cosig was
        produced by the Grumpkin secret key paired to `signer`. Under
        §0's TEE security assumption, that key never leaves the
        enclave; so the cosig was issued by the TEE under §6
        `EnclaveExitValid` discipline.
      - **§6 `EnclaveExitValid` + `EnclaveSpendValid`** — the TEE only
        signs after asserting that the burn tx's `tee_*` private logs
        match the canonical EXIT-domain preimage's per-operation
        fields. In particular, `has_log_metadata` /
        `has_log_required_nullifiers` / `has_log_tee_notes` /
        `has_log_exit_message_hashes` (§6 atoms) bind
        each existential witness to the burn tx's published log.
      - **A2** (`poseidon2_collision_free`) — the existential
        witnesses `(token, req_nulls, tee_notes, exits)` are uniquely
        determined by `(metadata_anchor, h_exit, signer, sig)`. The
        TEE could not have signed an alternative preimage whose
        Poseidon2 serialization collides.
      - **Committee correctness (C1)–(C5), §2** — `kpi → tx_effects`
        is derived faithfully by the committee. The burn tx's
        `private_logs` are committed verbatim into `TxEffects` after
        `find_tagged_da_component` runs (§11). Any block
        in the archive carries the committee-derived `tx_effects` for
        each of its txs.
      - **Archive monotonicity (A4)** — once a block is in the
        archive, it stays. The metadata anchor is in `l2`'s archive
        (premise 2), so the burn tx that emitted the matching log
        is in `l2.tx_effects`.

    *Discharging the axiom (future work):* expanding the archive
    model to track per-block `tx_hashes : List TxHash` plus a
    structural block→txs lookup would let us derive this from
    `committee_*` rules + (A4). Out of scope for (per
    the "Skolem vs. structural" decision elsewhere). -/
axiom chained_cosig_burn_tx_witness :
  ∀ (l2 : L2Trusted) (archive_root : MRoot)
    (metadata_anchor : BlockHash) (signer : Field × Field)
    (h_exit : Hash) (sig : GrumpkinSig) (token : Field)
    (req_nulls : List Nullifier) (tee_notes : List Field)
    (exits : List Hash),
    l2.proven_archive archive_root = true →
    archive_contains_block metadata_anchor archive_root →
    tee_sign_exit_ok metadata_anchor token h_exit
                     req_nulls tee_notes exits signer sig →
    ∃ txh : TxHash,
      (l2.tx_effects txh).tee_metadata =
        some (signer.1, signer.2, metadata_anchor) ∧
      (l2.tx_effects txh).tee_required_nullifiers = req_nulls ∧
      (l2.tx_effects txh).tee_notes = tee_notes ∧
      (l2.tx_effects txh).tee_exit_message_hashes = exits

/-- **`EnclaveFinalValid` ⇒ burn-tx witness.**

    Strengthens `EnclaveFinalValid.exit_chained_preimage` (which only
    extracts the chained Schnorr's existential witnesses) by additionally
    naming the burn `TxHash` whose committee-derived effects carry the
    matching DA logs. Composition: unfold `tee_sign_exit_chained_ok` to
    pull out the existential `(token, req_nulls, tee_notes, exits)`
    witnessing `tee_sign_exit_ok`, then invoke the
    `chained_cosig_burn_tx_witness` Skolemization.

    The output existential is structured so the named `txh` ranges
    over **the same** `(token, req_nulls, tee_notes, exits)` whose
    `tee_sign_exit_ok` premise the axiom consumed — the conjunction
    binds the witnesses field-by-field.

    Used (operation-context recovery): given the
    burn-tx witness, walk the trace backward through
    `tee_required_nullifiers` to recover input notes, and read off
    `tee_notes` + `tee_exit_message_hashes` to recover created notes
    and exits. -/
theorem EnclaveFinalValid.burn_tx_witness
    (s : GlobalState) (ctx : FinalCtx)
    (h : EnclaveFinalValid s ctx) :
    ∃ (txh : TxHash) (token : Field) (req_nulls : List Nullifier)
      (tee_notes : List Field) (exits : List Hash),
      tee_sign_exit_ok ctx.exit_metadata_anchor token ctx.exit_message_hash
                       req_nulls tee_notes exits ctx.exit_metadata_signer
                       ctx.exit_sig ∧
      (s.l2.tx_effects txh).tee_metadata =
        some (ctx.exit_metadata_signer.1, ctx.exit_metadata_signer.2,
              ctx.exit_metadata_anchor) ∧
      (s.l2.tx_effects txh).tee_required_nullifiers = req_nulls ∧
      (s.l2.tx_effects txh).tee_notes = tee_notes ∧
      (s.l2.tx_effects txh).tee_exit_message_hashes = exits := by
  obtain ⟨h_proven, h_archive, h_chained, _h_pk, _h_ecdsa, _h_bindings⟩ := h
  -- `tee_sign_exit_chained_ok` unfolds to the existential.
  obtain ⟨token, req_nulls, tee_notes, exits, h_schnorr⟩ := h_chained
  -- Apply the Skolemization axiom.
  obtain ⟨txh, h_meta, h_req, h_notes, h_exits⟩ :=
    chained_cosig_burn_tx_witness s.l2 ctx.archive_root
      ctx.exit_metadata_anchor ctx.exit_metadata_signer
      ctx.exit_message_hash ctx.exit_sig
      token req_nulls tee_notes exits
      h_proven h_archive h_schnorr
  exact ⟨txh, token, req_nulls, tee_notes, exits,
         h_schnorr, h_meta, h_req, h_notes, h_exits⟩

------------------------------------------------------------------------------
-- ## Operation-context recovery from a Schnorr cosig
--
-- Goal: From a verified `tee_sign_exit_ok` cosig (the Step-2 unfold of
-- `tee_sign_exit_chained_ok`), name an `OperationContext op` whose
-- structural projections match the cosig's preimage:
--
--   * `op.signer = signer`
--   * `op.spend.anchor = anchor`
--   * `op.spend.input_notes.map nullifier_of_note ++
--      op.deposits.map ClaimInputs.required_nullifier = req_nulls`
--   * `op.created.map silo = tee_notes`
--   * `op.exits.map ExitMsg.message_hash = exits`
--
-- Composed with the `EnclaveFinalValid.burn_tx_witness`,
-- this gives a single existential `EnclaveFinalValid.operation_context`
-- that names both a burn `TxHash` and an `OperationContext` with
-- matching tee_* logs / op-projections — the input to Milestones D
-- (LegitTrace), E (canonical-exit-hash binding), and H (injection
-- composition).
--
-- ## Why a Skolem axiom (and not a constructive recovery)
--
-- The TODO sketches three constructive helpers (`recover_input_notes`,
-- `recover_created_notes`, `recover_exits`). Two of them — input-note
-- and created-note recovery — would require an *inverse* of
-- `nullifier_of_note` and `silo`, which are opaque hashes. Without
-- the note-ledger inductive `LegitTrace` (which threads "every silo'd
-- hash in `tee_notes` is the silo of *some* `Legit s_next` note"
-- through `WellFormedTrace`), the inverses don't exist constructively.
--
-- Skolem path: `op_context_from_cosig` axiomatically delivers an `op`
-- with matching projections. Justification:
--
--   - **A1g** (`grumpkin_schnorr_unforgeable`): the cosig was issued
--     by the TEE secret key paired to `signer`. Under §0's TEE
--     security assumption, the TEE only signs after running §6
--     `EnclaveExitValid` against an explicit `OperationContext`.
--   - **A2** (`poseidon2_collision_free`): the canonical EXIT-domain
--     preimage is uniquely determined (modulo equivalent operation
--     contexts that produce identical projections). The TEE could
--     not have signed a different preimage that collides.
--   - **§6 `EnclaveExitValid`**: the TEE pins
--     `tee_sign_exit_ok op.spend.anchor s.portal.l2_bridge
--                       exit.message_hash
--                       (op.spend.input_notes.map nullifier_of_note ++
--                          op.deposits.map ClaimInputs.required_nullifier)
--                       (op.created.map silo)
--                       (op.exits.map ExitMsg.message_hash) op.signer
--                       exit_sig`,
--     so the cosig's parameters *are* the operation context's
--     projections by definition.
--
-- Discharging the axiom (future work): once the `LegitTrace`
-- threads the note-ledger inverse through `WellFormedTrace`, plus
-- structural model of `op.spend.creation_effects` and
-- `op.exits` reconstruction from `tx_effects.l2_to_l1_msgs`, the
-- existential becomes constructive. The axiom would then reduce to
-- packaging up the structurally-recovered fields. Out of scope for
-- C; tracked as future structural-discharge work.
--
-- ## Adversarial check — operation-context ambiguity
--
-- The axiom delivers **existence** of an operation context, not
-- uniqueness. Could two distinct `op₁`, `op₂` produce the same cosig?
--
-- Sources of ambiguity:
--
--   1. **Partition shift**: `req_nulls = inputs ++ deposits` could be
--      partitioned differently. If `op₁` has `inputs = [n₁, n₂]` and
--      `deposits = [d₁]`, while `op₂` has `inputs = [n₁]` and
--      `deposits = [d', d₁]` where `d'.required_nullifier =
--      nullifier_of_note n₂`, both produce the same `req_nulls` list.
--      Value conservation pins `d'.amount = n₂.amount`. Both ops
--      would be structurally valid; the cosig cannot distinguish.
--
--   2. **Note collision**: `nullifier_of_note` is opaque (not
--      injective by definition). Two distinct notes `n ≠ n'` could
--      have `nullifier_of_note n = nullifier_of_note n'`. By
--      `committee_nullifier_uniqueness` (C1), at most one of them
--      can be committed via `s.l2.nullifiers`; but the axiom doesn't
--      require commitment, so ambiguity persists structurally.
--
--   3. **Silo collision**: same story for `silo`.
--
-- For the φ injection, the ambiguity is **benign**: each
-- release event extracts *some* `op` (whichever the existential
-- picks), and the `LegitExit` chain built from that `op` is genuine
-- (ties back to honest deposits via the IH). Distinct
-- release events have distinct cosigs (by L8a/L8b/L6a + the cosig's
-- archive-root binding), so distinct existential extractions don't
-- collide as φ-images.
--
-- Not a soundness concern; flagged here so consumers don't depend
-- on uniqueness.
------------------------------------------------------------------------------

/-- **operation-context recovery from a verified
    Schnorr cosig.**

    Given a successful `tee_sign_exit_ok` cosig at `(anchor, token,
    h_exit, req_nulls, tee_notes, exits, signer, sig)`, produce an
    `OperationContext op` whose structural projections match the
    cosig's preimage. Skolemizes the TEE's `EnclaveExitValid`
    discipline.

    *Premise:* `tee_sign_exit_ok anchor token h_exit req_nulls tee_notes
    exits signer sig` — the cosig verifies via Grumpkin-Schnorr-Poseidon2
    over `canonicalExitTsd anchor token h_exit req_nulls tee_notes exits`.

    *Conclusion:* there exists `op : OperationContext` such that:
    - `op.signer = signer` (TEE Grumpkin pubkey),
    - `op.spend.anchor = anchor` (operation anchor block),
    - `op.spend.input_notes.map nullifier_of_note ++
        op.deposits.map ClaimInputs.required_nullifier = req_nulls`
      (concatenated nullifier projection equals the preimage's
      `required_nullifiers` field, in order),
    - `op.created.map silo = tee_notes` (silo'd hashes of created
      notes equal the preimage's `tee_notes`, in order),
    - `op.exits.map ExitMsg.message_hash = exits` (exit-message
      hashes equal the preimage's `exit_message_hashes`, in order).

    The `token` parameter is **not** projected onto `op` — the spec
    pins it as `s.portal.l2_bridge` at sign time (a one-shot init
    field; same byte-for-byte at every later state via `⊑`). The
    axiom carries it through as a witness so callers can chain to
    a state-coupling lemma if needed.

    *Justification:* see the section comment above (A1g + A2 +
    §6 `EnclaveExitValid` + committee correctness).

    *Note on `op.spend.creation_effects` / `op.deposits[*].l1_msg`
    / `op.exit_sigs`:* the axiom does not constrain these fields —
    they're implicit in the operation context but not pinned by the
    cosig's preimage. Downstream lemmas (the per-trace
    `LegitTrace` invariant for `creation_effects` legitimacy; the
    canonical-exit-hash axiom for `op.exits` recipient/amount via
    `l2_to_l1_msgs`) refine the existential when they need these
    fields. -/
axiom op_context_from_cosig :
  ∀ (anchor : BlockHash) (token : Field) (h_exit : Hash)
    (req_nulls : List Nullifier) (tee_notes : List Field)
    (exits : List Hash) (signer : Field × Field) (sig : GrumpkinSig),
    tee_sign_exit_ok anchor token h_exit req_nulls tee_notes exits signer sig →
    ∃ op : OperationContext,
      op.signer = signer ∧
      op.spend.anchor = anchor ∧
      op.spend.input_notes.map nullifier_of_note ++
        op.deposits.map ClaimInputs.required_nullifier = req_nulls ∧
      op.created.map silo = tee_notes ∧
      op.exits.map ExitMsg.message_hash = exits

/-- **`EnclaveFinalValid` ⇒ operation-context
    + burn-tx witness.**

    Composes (`EnclaveFinalValid.burn_tx_witness`) with
    the Skolem axiom (`op_context_from_cosig`) to produce a
    single existential naming both a burn `TxHash` and an
    `OperationContext`, with all four `tee_*` logs of the burn tx
    aligned with the operation context's structural projections, and
    the `signer` / `anchor` fields pinned to the cosig's
    `FinalCtx` arguments.

    *Output structure* (8 conjuncts):

      1. `(s.l2.tx_effects txh).tee_metadata = some (signer.1, signer.2,
          metadata_anchor)` — the metadata log identifies the cosig.
      2. `op.signer = ctx.exit_metadata_signer` — the op's signer
         equals the cosig's signer.
      3. `op.spend.anchor = ctx.exit_metadata_anchor` — the op's
         anchor equals the cosig's metadata anchor.
      4. `(s.l2.tx_effects txh).tee_required_nullifiers =
          op.spend.input_notes.map nullifier_of_note ++
          op.deposits.map ClaimInputs.required_nullifier` — the
         required-nullifier log equals the op's nullifier projection.
      5. `(s.l2.tx_effects txh).tee_notes = op.created.map silo` —
         the tee-notes log equals the op's silo'd-created projection.
      6. `(s.l2.tx_effects txh).tee_exit_message_hashes =
          op.exits.map ExitMsg.message_hash` — the exit-message-hash
         log equals the op's exit-hash projection.

    Used by the per-trace `LegitTrace` invariant to thread
    per-input-note legitimacy through the trace, by the
    canonical-exit-hash binding to recover `(recipient, amount)` for
    each exit, and by the trace-level injection composition to
    extend φ at each release step. -/
theorem EnclaveFinalValid.operation_context
    (s : GlobalState) (ctx : FinalCtx)
    (h : EnclaveFinalValid s ctx) :
    ∃ (op : OperationContext) (txh : TxHash),
      (s.l2.tx_effects txh).tee_metadata =
        some (ctx.exit_metadata_signer.1, ctx.exit_metadata_signer.2,
              ctx.exit_metadata_anchor) ∧
      op.signer = ctx.exit_metadata_signer ∧
      op.spend.anchor = ctx.exit_metadata_anchor ∧
      (s.l2.tx_effects txh).tee_required_nullifiers =
        op.spend.input_notes.map nullifier_of_note ++
          op.deposits.map ClaimInputs.required_nullifier ∧
      (s.l2.tx_effects txh).tee_notes = op.created.map silo ∧
      (s.l2.tx_effects txh).tee_exit_message_hashes =
        op.exits.map ExitMsg.message_hash := by
  -- Burn tx + Schnorr existential witnesses.
  obtain ⟨txh, token, req_nulls, tee_notes, exits, h_schnorr,
          h_meta, h_req, h_notes, h_exits⟩ :=
    EnclaveFinalValid.burn_tx_witness s ctx h
  -- Operation context from the verified cosig.
  obtain ⟨op, h_signer, h_anchor, h_in_dep, h_created, h_op_exits⟩ :=
    op_context_from_cosig ctx.exit_metadata_anchor token
      ctx.exit_message_hash req_nulls tee_notes exits
      ctx.exit_metadata_signer ctx.exit_sig h_schnorr
  -- Glue: each tx_effects-log equality threads through req_nulls /
  -- tee_notes / exits to the corresponding op projection.
  exact ⟨op, txh, h_meta, h_signer, h_anchor,
         h_req.trans h_in_dep.symm,
         h_notes.trans h_created.symm,
         h_exits.trans h_op_exits.symm⟩

------------------------------------------------------------------------------
-- ## Per-trace note-legitimacy invariant
--
-- Goal: strengthen `WellFormedTrace` (or, here, add a parallel
-- inductive `LegitTrace`) carrying the per-state property
--
--     ∀ txh : TxHash, ∀ silo_hash ∈ (s.l2.tx_effects txh).tee_notes,
--        ∃ n, silo n = silo_hash ∧ Legit s n.
--
-- I.e. every silo'd note hash that has ever been published as DA is
-- backed by a `Legit s` chain. We package this as
-- `NoteLegitInvariant : GlobalState → Prop` and have `LegitTrace`
-- carry it at every post-state.
--
-- ## Structure
--
-- The non-`T_l2_block` `Step` cases (deposit, l1withdraw, recover_msg,
-- recover_notes, freeze, register_pk) all leave `tx_effects`
-- *literally unchanged* (only `portal` and / or `l2.l1_to_l2_msgs`
-- evolve), so the invariant **transports automatically** via
-- `Legit.monotone` over `⊑`. We expose:
--
--   * `Step.ancestry`           — every honest step evolves along `⊑`;
--   * `Step.tx_effects_preserved` — every non-`T_l2_block` step
--     leaves `tx_effects` pointwise-unchanged;
--   * `NoteLegitInvariant.transport` — composes the two: invariant
--     persists across any state evolution along `⊑` that doesn't
--     change `tx_effects`.
--
-- The `T_l2_block` case is *the* substantive obligation: it's where
-- new `tx_effects` are introduced. The cleanest model would dispatch
-- on the tx kind (claim / transfer / multicall / burn) and apply
-- L1a (`L1a_claim_legit`) for claim arms, L1b (`L1b_spend_legit`)
-- for spend arms, with input legitimacy supplied by the trace IH.
-- Our spec model treats each L2 block as a monolithic `l2_after`
-- slice and does **not** structurally enumerate per-tx kinds — the
-- kind dispatch lives in the impl's `kpi → tx_effects` derivation
-- under committee correctness (C1)–(C5). We therefore expose
-- `LegitTrace.snoc`'s legitimacy premise as an **explicit
-- requirement** the trace builder must discharge for each block;
-- non-`T_l2_block` steps discharge it automatically via the
-- transport theorem.
--
-- This factoring is deliberate: the spec-level `LegitTrace` makes
-- the TEE-discipline assumption *visible* at every block, which is
-- exactly the place an adversary controlling the private kernels
-- could break legitimacy (see "Spend-arm legitimacy gap" in
-- the adversarial section above).
--
-- ## Adversarial check — spend-arm legitimacy gap
--
-- > if `T_l2_block` can produce a created note that doesn't satisfy
-- > `Legit` at the post-state, the trace can mint money out of thin
-- > air. Most likely surface for this would be the
-- > `add_approved_signer_unchecked` test escape (P-1) leaking into
-- > prod, but the formalization should also surface any subtler
-- > legitimacy hole.
--
-- The `LegitTrace` inductive *exposes* this gap — it forces the
-- trace builder to certify `NoteLegitInvariant s_next` at every
-- block. **The spec does not currently provide an axiom or theorem
-- of the form `WellFormedTrace τ → LegitTrace τ`** — we leave the
-- TEE-discipline assumption explicit. Two equivalent ways to close
-- this for the §8 injection theorem:
--
--   1. **Axiomatize**: add `axiom well_formed_implies_legit_trace :
--      ∀ τ, WellFormedTrace τ → LegitTrace τ`. This bundles the
--      per-tx case dispatch + L1a/L1b + committee correctness +
--      TEE discipline into one Skolem step.
--   2. **Take as a hypothesis**: have the §8 injection theorem
--      take `LegitTrace τ` as an additional hypothesis alongside
--      `WellFormedTrace τ`. The caller then has to discharge the
--      block-by-block premises.
--
-- We prefer (2) — it preserves the "explicit assumption" character
-- of the spec. P-1 (`add_approved_signer_unchecked`) is precisely
-- the implementation hole that would break (1)'s axiomatization
-- without making the breakage visible. With (2), if the impl has
-- a bug at a specific block, the trace builder cannot supply
-- `NoteLegitInvariant` at that block, and the proof obligation
-- *fails to compose* — the bug becomes visible to anyone trying
-- to prove the injection theorem against that trace.
--
-- ## Limits of `NoteLegitInvariant` for downstream
--
-- The invariant pins **created** notes (via `tee_notes` projection):
-- every silo'd hash → some `Legit` note. It does **not** directly
-- pin **input** notes consumed by a burn tx. To recover input-note
-- legitimacy, one needs:
--
--   1. The burn tx's `tee_required_nullifiers` (the operation-context recovery axioms above).
--   2. The creation tx for each input note (the prior tx whose
--      `tee_notes` carried the input note's silo'd hash).
--   3. Reverse lookup `nullifier_of_note → AssertedNote` via the
--      `EnclaveSpendValid`-required `siloed_unique_match` per-note
--      check on the creation effects.
--   4. `silo` "effective injectivity" — typically derivable from
--      `committee_nullifier_uniqueness` (C1) on `unique_note_hash`
--      under the standard nonce derivation, but not currently
--      modelled at the spec level.
--
-- Items (3) and (4) are downstream work — they
-- require either new axioms (e.g. `silo_injective`) or structural
-- expansion of `EnclaveSpendValid`'s `siloed_unique_match` atom.
-- This section delivers the **created-note** invariant; the
-- trace-level injection composition bridges from there to
-- **input-note** legitimacy as needed.
------------------------------------------------------------------------------

/-- Per-state note-legitimacy invariant.

    For every `txh` and every silo'd hash in
    `(s.l2.tx_effects txh).tee_notes`, there exists an `AssertedNote n`
    such that `silo n = silo_hash` and `Legit s n`.

    Equivalently: every TEE-attested siloed note hash published as DA
    at any point in the rollup's history (from `s`'s vantage point) is
    backed by a `Legit` chain rooted in honest L1 deposits.

    "Vacuously true" for any `txh` whose `tx_effects txh` is the
    `Inhabited` default (empty `tee_notes`); only `txh`s actually
    committed by the rollup carry non-trivial obligations. -/
def NoteLegitInvariant (s : GlobalState) : Prop :=
  ∀ (txh : TxHash) (silo_hash : Field),
    silo_hash ∈ (s.l2.tx_effects txh).tee_notes →
    ∃ n : AssertedNote, silo n = silo_hash ∧ Legit s n

/-- `s ⊑ applyDeposit s m`. The post-state extends `l1_to_l2_msgs`
    by `m` and bumps `portal.locked` (which is not tracked by `⊑`);
    everything else in `StateAncestor`'s 8 conjuncts is unchanged. -/
private theorem applyDeposit_ancestor (s : GlobalState) (m : L1L2Msg) :
    s ⊑ applyDeposit s m := by
  refine ⟨List.prefix_rfl, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_⟩
  · intro r h; exact h
  · intro m' h
    show (if m' = m then true else s.l2.l1_to_l2_msgs m') = true
    by_cases heq : m' = m
    · rw [if_pos heq]
    · rw [if_neg heq]; exact h
  · intro ν h; exact h
  · intro a _; rfl
  · intro d h; exact h
  · intro ν h; exact h
  · intro p h; exact h
  · intro snap h; exact h
  · rfl

/-- `s ⊑ applyL1Withdraw s ctx exit epoch leafIdx`. The post-state
    only changes `portal.locked`, `portal.withdrawals_spent` (extended
    with `digest`), and `portal.consumed_outbox` (not tracked by `⊑`). -/
private theorem applyL1Withdraw_ancestor
    (s : GlobalState) (ctx : FinalCtx) (exit : ExitMsg)
    (epoch leafIdx : Nat) :
    s ⊑ applyL1Withdraw s ctx exit epoch leafIdx := by
  refine ⟨List.prefix_rfl, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_⟩
  · intro r h; exact h
  · intro m h; exact h
  · intro ν h; exact h
  · intro a _; rfl
  · intro d h
    show (if d = exit_final_digest ctx.archive_root
                (withdrawal_digest ctx.tx_hash exit.message_hash)
                exit.message_hash
          then true
          else s.portal.withdrawals_spent d) = true
    by_cases heq : d = exit_final_digest ctx.archive_root
                                          (withdrawal_digest ctx.tx_hash
                                                             exit.message_hash)
                                          exit.message_hash
    · rw [if_pos heq]
    · rw [if_neg heq]; exact h
  · intro ν h; exact h
  · -- consumed_outbox monotone: applyL1Withdraw extends with (epoch, leafIdx)
    intro p h
    show (if p = (epoch, leafIdx) then true else s.portal.consumed_outbox p) = true
    by_cases heq : p = (epoch, leafIdx)
    · rw [if_pos heq]
    · rw [if_neg heq]; exact h
  · intro snap h; exact h  -- applyL1Withdraw doesn't touch freeze
  · rfl

/-- `s ⊑ applyRecoverMsg s exit epoch leafIdx`. The post-state only
    changes `portal.locked` and `portal.consumed_outbox`, neither of
    which is tracked by `⊑`. -/
private theorem applyRecoverMsg_ancestor
    (s : GlobalState) (exit : ExitMsg) (epoch leafIdx : Nat) :
    s ⊑ applyRecoverMsg s exit epoch leafIdx := by
  refine ⟨List.prefix_rfl, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_⟩
  · intro r h; exact h
  · intro m h; exact h
  · intro ν h; exact h
  · intro a _; rfl
  · intro d h; exact h
  · intro ν h; exact h
  · -- consumed_outbox monotone: applyRecoverMsg extends with (epoch, leafIdx)
    intro p h
    show (if p = (epoch, leafIdx) then true else s.portal.consumed_outbox p) = true
    by_cases heq : p = (epoch, leafIdx)
    · rw [if_pos heq]
    · rw [if_neg heq]; exact h
  · intro snap h; exact h  -- applyRecoverMsg doesn't touch freeze
  · rfl

/-- `s ⊑ applyRecoverNotes s fctx`. The post-state changes
    `portal.locked` and extends `portal.forced_exit_nullifiers_spent`. -/
private theorem applyRecoverNotes_ancestor
    (s : GlobalState) (fctx : ForcedExitCtx) :
    s ⊑ applyRecoverNotes s fctx := by
  refine ⟨List.prefix_rfl, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_⟩
  · intro r h; exact h
  · intro m h; exact h
  · intro ν h; exact h
  · intro a _; rfl
  · intro d h; exact h
  · intro ν h
    show (if ν ∈ fctx.nullifiers then true
          else s.portal.forced_exit_nullifiers_spent ν) = true
    by_cases hin : ν ∈ fctx.nullifiers
    · rw [if_pos hin]
    · rw [if_neg hin]; exact h
  · intro p h; exact h
  · intro snap h; exact h  -- applyRecoverNotes doesn't touch freeze
  · rfl

/-- `s ⊑ applyFreeze s snap` requires the `s.portal.freeze = none`
    premise (per `Step.freeze`'s constructor) to thread freeze
    monotonicity: any prior `s.freeze = some snap'` would conflict
    with `applyFreeze`'s overwriting to `some snap`. The other 9
    `StateAncestor` conjuncts are vacuous (the rest of the state is
    pinned by `applyFreeze`'s structural unchanged-ness). -/
private theorem applyFreeze_ancestor
    (s : GlobalState) (snap : FrozenSnap)
    (h_none : s.portal.freeze = none) :
    s ⊑ applyFreeze s snap := by
  refine ⟨List.prefix_rfl, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_⟩
  · intro r h; exact h
  · intro m h; exact h
  · intro ν h; exact h
  · intro a _; rfl
  · intro d h; exact h
  · intro ν h; exact h
  · intro p h; exact h
  · -- Freeze monotonicity: if s.freeze = some snap', then `applyFreeze`'s
    -- post-state has freeze = some snap. The premise `h_none : s.freeze = none`
    -- contradicts the antecedent, so the implication is vacuously true.
    intro snap' h
    rw [h_none] at h
    exact Option.noConfusion h
  · rfl

/-- `s ⊑ applyRegisterPk s addr pk m` under the Step premise that
    `s.tee_bindings addr = none`. The post-state extends
    `tee_bindings` at `addr` (write-once-true; the premise blocks
    overwriting an existing binding) and `l1_to_l2_msgs` by `m`. -/
private theorem applyRegisterPk_ancestor
    (s : GlobalState) (addr : EthAddr) (pk : Field × Field) (m : L1L2Msg)
    (h_binding : s.portal.tee_bindings addr = none) :
    s ⊑ applyRegisterPk s addr pk m := by
  refine ⟨List.prefix_rfl, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_⟩
  · intro r h; exact h
  · intro m' h
    show (if m' = m then true else s.l2.l1_to_l2_msgs m') = true
    by_cases heq : m' = m
    · rw [if_pos heq]
    · rw [if_neg heq]; exact h
  · intro ν h; exact h
  · intro a h_ne
    show s.portal.tee_bindings a =
         (if a = addr then some pk else s.portal.tee_bindings a)
    by_cases heq : a = addr
    · rw [heq] at h_ne
      exact absurd h_binding h_ne
    · rw [if_neg heq]
  · intro d h; exact h
  · intro ν h; exact h
  · intro p h; exact h
  · intro snap h; exact h  -- applyRegisterPk doesn't touch freeze
  · rfl

/-- Every honest `Step` evolves the state along `⊑`. The `T_l2_block`
    constructor carries `s ⊑ s'` directly as a premise; the other six
    constructors delegate to per-`apply*` ancestor lemmas. -/
theorem Step.ancestry {s s' : GlobalState} {t : Transition}
    (h : Step s t s') : s ⊑ s' := by
  cases h with
  | deposit m _ _ => exact applyDeposit_ancestor s m
  | l2_block _ _ h_anc => exact h_anc
  | l1withdraw ctx exit epoch leafIdx _ _ _ _ _ _ _ _ =>
      exact applyL1Withdraw_ancestor s ctx exit epoch leafIdx
  | recover_msg _ exit epoch leafIdx _ _ _ _ _ _ _ _ _ _ =>
      exact applyRecoverMsg_ancestor s exit epoch leafIdx
  | recover_notes fctx _ _ _ _ _ _ _ _ _ =>
      exact applyRecoverNotes_ancestor s fctx
  | freeze snap h_none _ => exact applyFreeze_ancestor s snap h_none
  | register_pk addr pk m h_binding =>
      exact applyRegisterPk_ancestor s addr pk m h_binding

/-- `tx_effects` is preserved by every non-`T_l2_block` `Step`.

    The six non-block `apply*` functions only modify portal fields
    and (for deposit / register_pk) `l1_to_l2_msgs`; none touch
    `tx_effects`, so the equality holds by `rfl` in each case. -/
theorem Step.tx_effects_preserved
    {s s' : GlobalState} {t : Transition}
    (h : Step s t s')
    (h_not_l2_block : ∀ kpi l2_after, t ≠ Transition.T_l2_block kpi l2_after) :
    s'.l2.tx_effects = s.l2.tx_effects := by
  cases h with
  | deposit _ _ _ => rfl
  | l2_block kpi l2_after _ =>
      exact absurd rfl (h_not_l2_block kpi l2_after)
  | l1withdraw _ _ _ _ _ _ _ _ _ _ _ _ => rfl
  | recover_msg _ _ _ _ _ _ _ _ _ _ _ _ _ _ => rfl
  | recover_notes _ _ _ _ _ _ _ _ _ _ => rfl
  | freeze _ _ _ => rfl
  | register_pk _ _ _ _ => rfl

/-- Transport `NoteLegitInvariant` across an evolution along `⊑`
    that does not change `tx_effects`. The `Legit` witness for each
    silo'd hash lifts via `Legit.monotone`.

    Combined with `Step.ancestry` and `Step.tx_effects_preserved`,
    this discharges the `LegitTrace.snoc` premise automatically for
    every non-`T_l2_block` step. -/
theorem NoteLegitInvariant.transport
    (s s' : GlobalState)
    (h_anc : s ⊑ s')
    (h_tx : s'.l2.tx_effects = s.l2.tx_effects)
    (h_inv : NoteLegitInvariant s) :
    NoteLegitInvariant s' := by
  intro txh silo_hash hsh
  rw [h_tx] at hsh
  obtain ⟨n, h_silo, h_legit⟩ := h_inv txh silo_hash hsh
  exact ⟨n, h_silo, Legit.monotone s s' n h_anc h_legit⟩

/-- Inductive analogue of `WellFormedTrace` carrying the per-state
    note-legitimacy invariant.

    * **`nil`**: the trace is empty; the invariant must hold at the
      initial state. For "from initial state" deployments where
      `l2.tx_effects` is the `Inhabited` default (empty `tee_notes`
      everywhere), the premise is vacuously satisfiable.
    * **`snoc`**: extending a `LegitTrace` by an honest `Step`
      requires the invariant at the new post-state. For non-`T_l2_block`
      steps the discharge is mechanical (`NoteLegitInvariant.transport`
      via `Step.ancestry` + `Step.tx_effects_preserved`); for
      `T_l2_block` it is **substantive** — the trace builder must
      certify the legitimacy of every newly-attested silo'd hash
      in the block's `tx_effects` against L1a/L1b and the per-tx
      cosig discipline.

    `LegitTrace τ` therefore makes the TEE-discipline assumption
    visible at every block boundary; the §8 injection theorem
    consumes both `WellFormedTrace τ` and `LegitTrace τ`
    rather than axiomatizing one from the other. See the
    "spend-arm legitimacy gap" adversarial check above. -/
inductive LegitTrace : Trace → Prop where
  | nil (s : GlobalState) :
      NoteLegitInvariant s →
      LegitTrace ⟨s, []⟩
  | snoc (τ : Trace) (t : Transition) (s_next : GlobalState) :
      LegitTrace τ →
      Step τ.lastState t s_next →
      NoteLegitInvariant s_next →
      LegitTrace ⟨τ.initial, τ.steps ++ [(t, s_next)]⟩

/-- The legitimacy invariant holds at the final state of any
    `LegitTrace τ`. Discharged by case analysis on `LegitTrace`'s
    constructors: `nil` carries the invariant directly; `snoc`
    carries it on the new post-state, which is `τ.lastState` after
    `List.getLast?_concat` reduction. -/
theorem LegitTrace.lastState_invariant
    (τ : Trace) (h : LegitTrace τ) :
    NoteLegitInvariant τ.lastState := by
  cases h with
  | nil s h_inv => exact h_inv
  | snoc τ' t s_next _h_ih _h_step h_inv =>
    -- `Trace.lastState ⟨τ'.initial, τ'.steps ++ [(t, s_next)]⟩ = s_next`
    -- by `List.getLast?_concat`, mirroring `Trace_lastState_snoc` later.
    have h_eq : Trace.lastState ⟨τ'.initial, τ'.steps ++ [(t, s_next)]⟩ = s_next := by
      show (match (τ'.steps ++ [(t, s_next)]).getLast? with
            | some p => p.snd
            | none => τ'.initial) = s_next
      rw [List.getLast?_concat]
    rw [h_eq]
    exact h_inv

/-- The legitimacy invariant holds at the initial state of any
    `LegitTrace τ`. Proved by induction: in `nil` the invariant is
    direct; in `snoc` the trace's `initial` equals the predecessor's
    `initial`, recovered via the IH. -/
theorem LegitTrace.initial_invariant
    (τ : Trace) (h : LegitTrace τ) :
    NoteLegitInvariant τ.initial := by
  induction h with
  | nil _s h_inv => exact h_inv
  | snoc _ _ _ _ _ _ ih => exact ih

/-- Builder helper: extend a `LegitTrace` by a non-`T_l2_block` step,
    discharging the snoc legitimacy premise via the transport
    theorem. The trace builder gets to skip the explicit invariant
    proof for these "structural" steps; only `T_l2_block` requires
    the substantive per-tx discharge. -/
theorem LegitTrace.snoc_transport
    (τ : Trace) (t : Transition) (s_next : GlobalState)
    (h : LegitTrace τ)
    (h_step : Step τ.lastState t s_next)
    (h_not_l2_block :
        ∀ kpi l2_after, t ≠ Transition.T_l2_block kpi l2_after) :
    LegitTrace ⟨τ.initial, τ.steps ++ [(t, s_next)]⟩ :=
  LegitTrace.snoc τ t s_next h h_step
    (NoteLegitInvariant.transport τ.lastState s_next
      (Step.ancestry h_step)
      (Step.tx_effects_preserved h_step h_not_l2_block)
      (LegitTrace.lastState_invariant τ h))

------------------------------------------------------------------------------
-- ## Frozen-archive nullifier-tree binding
--
-- Goal: discharge `L6_partition_disjoint_inputs`'s
-- `frozen_nullifiers snap (nullifier_of_note n_msg) = true` hypothesis
-- for the recover_msg side. This is the "input was L2-spent before
-- freeze" claim that's needed for the cross-path disjointness with
-- `T_recover_notes` (where the verifier's clause (iv) gives
-- `frozen_nullifiers snap ν = false` for forced-exit inputs).
--
-- ## Approach
--
-- The TODO's structural sketch was: add per-tx `epoch : Nat` to
-- `TxEffects`, define `frozen_nullifiers` semantically over
-- `(snap, ν, l2)`, and add a `Step.recover_msg` premise tying the
-- outbox `(epoch, leafIdx)` to the burn tx's epoch. That refactor
-- would change `frozen_nullifiers`'s arity (currently
-- `FrozenSnap → Nullifier → Bool`) and ripple through every
-- use-site (`L6_cross_path_disjoint`,
-- `L6_partition_disjoint_inputs`, `forced_exit_verifier_sound`,
-- `EnclaveForcedExitValid`, `Step.recover_notes`).
--
-- We take the **Skolem path** — keep `frozen_nullifiers`'s signature
-- unchanged, and add a single axiom
-- `required_nullifier_frozen_at_anchor` that bundles the
-- archive-containment ⇒ frozen-tree-membership chain. The axiom's
-- premises (`archive_contains_block anc snap.archive_root` plus
-- the burn tx's `tee_metadata = some (signer, anc)`) are exactly
-- what `EnclaveFinalValid` + `Step.recover_msg`'s `archive_root =
-- snap.archive_root` premise + the burn-tx witness
-- supply. The helper `Step.recover_msg_required_nullifiers_frozen`
-- composes them and exposes the result as a single existential
-- ready for the trace-level injection.
--
-- ## Justification of the Skolem axiom
--
--   - **Archive containment** (`archive_contains_block anc
--     snap.archive_root`): the operation anchor is a leaf in the
--     archive tree at the freeze archive root.
--   - **Burn tx ⇒ archive position**: the burn tx that emitted
--     the cosig's preimage was committed at some block in the
--     archive (otherwise the L1 outbox membership check that
--     `Step.recover_msg` implicitly relies on would fail). Since
--     the L1 sees `archive_root = snap.archive_root`, the burn tx's
--     containing block is in the frozen archive.
--   - **Required-nullifier inclusion** (impl invariant flagged in
--     the "spec gap"): the impl's
--     `validation.nr::validate_required_nullifiers` enforces
--     `tee_required_nullifiers ⊆ tx.nullifiers`. So the burn tx's
--     `nullifiers` field contains every entry in
--     `tee_required_nullifiers`.
--   - **Frozen-archive nullifier-tree closure** (committee + A4):
--     the frozen archive's nullifier tree (the predicate
--     `frozen_nullifiers snap`) captures every nullifier emitted
--     by a tx whose containing block is in the frozen archive.
--
-- The Skolem axiom bundles all four into a single statement. A
-- structural discharge would expand `TxEffects` with epoch tracking
-- (per the TODO's option 1) and unfold `frozen_nullifiers`'s body;
-- out of scope here per the Skolem-vs-structural decision matching
-- the operation-context recovery axioms above.
--
-- ## Adversarial check — cross-path overlap
--
-- > if a burn tx's nullifiers can fail to land in the frozen
-- > archive, the same balance can be recovered via both
-- > `T_recover_msg` and `T_recover_notes` — double-spend.
--
-- Under the axiom, this cannot happen: every burn tx anchored in
-- the frozen archive has its `tee_required_nullifiers` in the
-- frozen-archive nullifier tree. Combined with
-- `forced_exit_verifier_sound`'s clause (iv) (the recover_notes
-- side's nullifiers are NOT in the frozen tree),
-- `L6_partition_disjoint_inputs` discharges to the structural
-- disjointness needed.
--
-- **Spec gap**: the axiom *implicitly* relies on
-- `tee_required_nullifiers ⊆ tx.nullifiers` (the impl's
-- `validate_required_nullifiers` invariant). The downstream
-- `required_nullifiers_in_nullifiers` axiom lifts this inclusion
-- to the spec layer explicitly. The frozen-tree axiom here
-- captures the *consequence* (nullifiers frozen) without
-- exposing the intermediate inclusion.
------------------------------------------------------------------------------

/-- **required nullifiers of a burn tx anchored
    in the frozen archive are themselves in the frozen-archive
    nullifier tree.**

    *Premises:*

      1. `archive_contains_block anc snap.archive_root` — the
         operation anchor `anc` is in the archive at the freeze
         archive root.
      2. `(l2.tx_effects txh).tee_metadata = some (signer.1,
          signer.2, anc)` — the tx with hash `txh` published a
         metadata log binding it to operation anchor `anc` and
         signer `(signer.1, signer.2)`.

    *Conclusion:* every nullifier in
    `(l2.tx_effects txh).tee_required_nullifiers` satisfies
    `frozen_nullifiers snap ν = true` — i.e., it is in the frozen
    archive's nullifier tree.

    *Justification* (Skolem of four impl-level facts; see section
    comment above for the full chain):

      - Archive containment + L1 outbox membership ⇒ burn tx's
        containing block is in the frozen archive.
      - Impl invariant (`validate_required_nullifiers`) ⇒
        `tee_required_nullifiers ⊆ tx.nullifiers`.
      - Frozen-archive nullifier-tree closure (committee + A4) ⇒
        every nullifier emitted by a pre-freeze tx is in the
        frozen tree.

    *Discharging* (future work): expanding `TxEffects` with per-tx
    `epoch : Nat` plus a structural definition of
    `frozen_nullifiers` over `(snap, ν, l2)` would derive this from
    `committee_*` rules + (A4). Out of scope per Milestones B/C/F's
    Skolem-vs-structural decision. -/
axiom required_nullifier_frozen_at_anchor :
  ∀ (l2 : L2Trusted) (snap : FrozenSnap) (anc : BlockHash)
    (signer : Field × Field) (txh : TxHash),
    archive_contains_block anc snap.archive_root →
    (l2.tx_effects txh).tee_metadata = some (signer.1, signer.2, anc) →
    ∀ ν ∈ (l2.tx_effects txh).tee_required_nullifiers,
      frozen_nullifiers snap ν = true

/-- **`Step.recover_msg` ⇒ burn tx's required
    nullifiers are frozen.**

    Composes the `EnclaveFinalValid.burn_tx_witness` (burn
    tx witness from the chained cosig), `Step.recover_msg`'s
    `ctx.archive_root = snap.archive_root` premise (the cosig is
    anchored at the freeze archive root), and the
    `required_nullifier_frozen_at_anchor` Skolem axiom to deliver
    a single existential naming:

      * the freeze snapshot `snap` (with `s.portal.freeze = some snap`),
      * the burn `TxHash txh`,
      * the chained Schnorr's existential witnesses
        `(token, req_nulls, tee_notes, exits)`,

    plus aligned `tx_effects` projections (matching above) and
    the headline conclusion: every nullifier in `req_nulls` (= the
    burn tx's `tee_required_nullifiers`) satisfies
    `frozen_nullifiers snap ν = true`.

    Used (φ injection): for each `T_recover_msg`
    release event in the trace, this delivers a list of frozen-tree
    nullifiers that pair with the corresponding `T_recover_notes`
    release event's NOT-frozen nullifiers (from
    `forced_exit_verifier_sound` clause (iv)) — feeding
    `L6_partition_disjoint_inputs` to derive cross-path
    disjointness of the two release paths' input sets. -/
theorem Step.recover_msg_required_nullifiers_frozen
    {s s' : GlobalState} {ctx : FinalCtx} {exit : ExitMsg}
    {epoch leafIdx : Nat}
    (h_step : Step s (Transition.T_recover_msg ctx exit epoch leafIdx) s') :
    ∃ (snap : FrozenSnap) (txh : TxHash) (token : Field)
      (req_nulls : List Nullifier) (tee_notes : List Field)
      (exits : List Hash),
      s.portal.freeze = some snap ∧
      ctx.archive_root = snap.archive_root ∧
      tee_sign_exit_ok ctx.exit_metadata_anchor token ctx.exit_message_hash
                       req_nulls tee_notes exits ctx.exit_metadata_signer
                       ctx.exit_sig ∧
      (s.l2.tx_effects txh).tee_metadata =
        some (ctx.exit_metadata_signer.1, ctx.exit_metadata_signer.2,
              ctx.exit_metadata_anchor) ∧
      (s.l2.tx_effects txh).tee_required_nullifiers = req_nulls ∧
      (s.l2.tx_effects txh).tee_notes = tee_notes ∧
      (s.l2.tx_effects txh).tee_exit_message_hashes = exits ∧
      ∀ ν ∈ req_nulls, frozen_nullifiers snap ν = true := by
  cases h_step with
  | recover_msg _ _ _ _ snap h_freeze _h_epoch h_archive h_valid _ _ _ _ _ =>
    -- Extract the burn tx witness from `EnclaveFinalValid`.
    obtain ⟨txh, token, req_nulls, tee_notes, exits, h_schnorr,
            h_meta, h_req, h_notes, h_exits⟩ :=
      EnclaveFinalValid.burn_tx_witness s ctx h_valid
    -- Pull `archive_contains_block ctx.exit_metadata_anchor ctx.archive_root`
    -- out of `EnclaveFinalValid` and rewrite via `h_archive`.
    obtain ⟨_, h_archive_block, _, _, _, _⟩ := h_valid
    rw [h_archive] at h_archive_block
    -- Bundle into the existential; the final ∀ ν conjunct uses the
    -- axiom on each `ν ∈ req_nulls`.
    refine ⟨snap, txh, token, req_nulls, tee_notes, exits,
            h_freeze, h_archive, h_schnorr, h_meta, h_req, h_notes,
            h_exits, ?_⟩
    intro ν h_in
    -- `h_in : ν ∈ req_nulls`; rewrite via `h_req` to put it back
    -- in the burn tx's `tee_required_nullifiers` form, then apply
    -- the axiom.
    apply required_nullifier_frozen_at_anchor s.l2 snap
      ctx.exit_metadata_anchor ctx.exit_metadata_signer txh
      h_archive_block h_meta
    rw [h_req]
    exact h_in

------------------------------------------------------------------------------
-- ## Pairwise φ-image distinctness (input-nullifier disjointness)
--
-- For two distinct release events `r₁, r₂` in a `WellFormedTrace τ`,
-- their underlying input-note nullifier sets are disjoint. This is
-- the pairwise-disjointness property the §8 injection theorem needs:
-- φ : releases τ → LegitExit witnesses injective with disjoint
-- inputs is what upgrades the §8 numerical bound to "no money
-- diverted."
--
-- The argument decomposes as:
--
--   (a) Same-path replay-set monotonicity (L8a / L8b / L6a above).
--       Lifted to trace-level corollaries.
--   (b) Distinct identifier ⇒ distinct input chain, per-path.
--   (c) Cross-path disjointness:
--       (c.1) `T_recover_msg` vs. `T_recover_notes`: covered by
--             `L6_partition_disjoint_inputs` plus the frozen-tree
--             axiom above.
--       (c.2) Pre-freeze `T_l1withdraw` vs. post-freeze `T_recover_*`:
--             pre-freeze burn-tx nullifiers land in the frozen tree
--             (frozen-tree axiom); `T_recover_notes` inputs are *not*
--             in the frozen tree (`forced_exit_verifier_sound` clause
--             iv).
--
-- The Skolem axioms below close three structural concerns that the
-- pairwise-disjointness argument needs:
--
-- 1. **`required_nullifiers_in_nullifiers`** — every entry in
--    `tx.tee_required_nullifiers` is in `tx.nullifiers`. Mirrors the
--    impl's `validation.nr::validate_required_nullifiers` invariant.
--    Combined with `committee_nullifier_uniqueness` (C1), this gives
--    the foundational "shared input nullifier ⇒ shared burn tx"
--    lemma.
--
-- 2. **`frozen_nullifiers_archive_root_unique`** — two `FrozenSnap`s
--    with the same `archive_root` produce the same
--    `frozen_nullifiers` Boolean map. Structural fact: the
--    frozen-archive nullifier tree is committed by the archive root,
--    so the predicate it induces is a function of `archive_root` (the
--    other `FrozenSnap` fields — `checkpoint_number`, `epoch_number`,
--    `epoch_out_hash` — only affect outbox bookkeeping, not the L2
--    nullifier tree). This lets us equate a
--    `forced_exit_verifier_sound`-existential snap with the state's
--    `s.portal.freeze`-snap when the archive roots agree.
--
-- 3. **`tee_exit_message_hashes_max_one`** — every tx's
--    `oxideTeeExitMessageHashes` DA log has at most one entry.
--    Mirrors the impl's `MAX_EXITS = 1` constraint (`[Field; 1]` in
--    `noir-projects/asserted_token_contract/src/da.nr`). Multi-exit
--    burn txs are forbidden at the contract level; this axiom lifts
--    that restriction up to the spec layer.
--
-- 4. **`enclave_final_canonical_tx_hash`** — in any successful
--    `EnclaveFinalValid s ctx`, `ctx.tx_hash` IS the burn tx whose
--    `tee_metadata` log identifies the cosig, and
--    `ctx.exit_message_hash` is in that tx's
--    `tee_exit_message_hashes` log. Mirrors the impl's `signFinalExit`
--    flow.
--
-- 5. **`tx_effects_monotone_along_ancestor`** — once a tx has been
--    committed (its DA-published metadata log is non-empty), its
--    `TxEffects` record is preserved as the trusted L2 slice evolves.
--
-- 6. **`archive_contains_block_implies_list_membership`** — at any
--    proven archive root, any block with a valid Merkle membership
--    proof is in `s.l2.archive` (the committee-built block list).
--
-- The two structural premises on `Step` (the
-- `OutboxMembership ctx.tx_hash exit.message_hash epoch leafIdx`
-- premise on `Step.l1withdraw` / `Step.recover_msg` and the
-- archive-extension premise `∀ β ∈ s.l2.archive,
-- archive_contains_block β snap.archive_root` on `Step.freeze`) are
-- also load-bearing for this section's argument; they live in
-- `Transitions.lean` next to the constructors.
--
-- The chain of reasoning the section lemmas deliver:
--
--   * `shared_required_nullifier_same_tx` — shared input nullifier ⇒
--     shared burn tx (via 1 + `committee_nullifier_uniqueness`).
--   * `same_burn_tx_same_exit_message_hash` — shared burn tx + both
--     events use the cosig over this tx ⇒ shared
--     `ctx.exit_message_hash` (via 3 + 4).
--   * `Step.recover_notes_input_witness` — `forced_exit_verifier_sound`
--     packaged Step-keyed.
--   * `recover_msg_recover_notes_inputs_disjoint` — cross-path
--     disjointness for the post-freeze `T_recover_msg` vs.
--     `T_recover_notes` pair (via 2 + the frozen-tree axiom).
--
-- These feed into the trace-level same-path / cross-path
-- disjointness theorems in `InputDisjointness.lean`.
------------------------------------------------------------------------------

/-- **`tee_required_nullifiers ⊆ tx.nullifiers`.**

    *Statement:* every entry in a tx's `tee_required_nullifiers` DA log
    is also in the tx's `nullifiers` (the committee-emitted nullifier
    set).

    *Justification:* mirrors the impl-side invariant enforced by
    `noir-projects/asserted_token_contract/src/validation.nr::
    validate_required_nullifiers`, which loops over each non-zero
    entry in the extracted `oxideTeeRequiredNullifiers` log and
    asserts the entry appears once in the tx's emitted nullifiers.
    The committee's deterministic `kpi → tx_effects` derivation
    (per §2 / §11) preserves this invariant.

    *Why a Skolem axiom rather than a structural strengthening:*
    structurally, this would need to expand `EnclaveExitValid` /
    `EnclaveSpendValid` (or `TxEffects`) with a per-tx assertion that
    the `tee_required_nullifiers` projection coincides with a subset
    of the `nullifiers` projection. That refactor would ripple
    through every existing Step / Legit / EnclaveExit proof. Skolem
    keeps the change localized — one axiom, one consumer
    (`shared_required_nullifier_same_tx`, below). -/
axiom required_nullifiers_in_nullifiers :
  ∀ (tx : TxEffects), ∀ ν ∈ tx.tee_required_nullifiers,
    ν ∈ tx.nullifiers

/-- **`frozen_nullifiers` is determined by
    `archive_root`.**

    *Statement:* two `FrozenSnap` records with the same `archive_root`
    induce the same `frozen_nullifiers` Boolean function.

    *Justification:* the frozen-archive nullifier tree is one of the
    sub-trees committed to by the L2 archive root. The other
    `FrozenSnap` fields (`checkpoint_number`, `epoch_number`,
    `epoch_out_hash`) are L1-side / outbox bookkeeping and don't
    affect the L2 nullifier-tree state. So a `FrozenSnap` whose
    `archive_root` points to a specific archive head fixes the
    nullifier tree (and hence the `frozen_nullifiers` predicate)
    deterministically.

    *Use site:* the cross-path disjointness lemma needs to apply
    `L6_partition_disjoint_inputs` to a single `snap`. The
    recover_msg side delivers a snap from `s.portal.freeze` (via
    `Step.recover_msg_required_nullifiers_frozen`); the recover_notes
    side delivers an existential snap from `forced_exit_verifier_sound`.
    Both snaps share the same `archive_root` (recover_msg by the Step
    premise; recover_notes by the verifier-sound axiom's first
    conjunct). This axiom equates their `frozen_nullifiers` predicates,
    closing the loop. -/
axiom frozen_nullifiers_archive_root_unique :
  ∀ (snap₁ snap₂ : FrozenSnap),
    snap₁.archive_root = snap₂.archive_root →
    frozen_nullifiers snap₁ = frozen_nullifiers snap₂

/-- **`tee_exit_message_hashes.length ≤ 1`
    (G1 fix).**

    *Statement:* every tx's `oxideTeeExitMessageHashes` DA log payload
    contains at most one entry.

    *Justification:* mirrors the impl's `MAX_EXITS = 1` constraint
    (TODO Part B (G1); `[Field; 1]` in
    `noir-projects/asserted_token_contract/src/da.nr`). The
    `find_tagged_da_component` extractor (`da_extractors.ts::
    extractExitMessageHashes`) requires the log to be at most one
    entry post-extraction. Multi-exit burn txs are forbidden at the
    contract level — this axiom lifts that restriction up to the
    spec layer.

    *Why a flat axiom rather than a structural type change:* changing
    `TxEffects.tee_exit_message_hashes` from `List Hash` to
    `Option Hash` would ripple through every existing predicate
    (`has_log_exit_message_hashes`, `EnclaveExitValid`,
    `canonicalExitTsd.exit_message_hashes`, the chained-cosig
    existential, etc.). The flat axiom localizes the constraint to
    one consumer (the pairwise-distinctness via the
    "shared burn tx ⇒ shared exit message" derivation).

    Without this axiom, multi-exit burn txs would admit shared-input
    pairs across distinct release events. With this axiom, a
    successful release event + same burn tx ⇒ same exit message hash
    (modulo `List.mem` on a singleton). -/
axiom tee_exit_message_hashes_max_one :
  ∀ (tx : TxEffects), tx.tee_exit_message_hashes.length ≤ 1

/-- **`EnclaveFinalValid` canonicalizes
    `ctx.tx_hash` to the burn tx (and pins exit-message membership).**

    *Statement:* in any successful `EnclaveFinalValid s ctx`,
    `ctx.tx_hash` IS the burn tx whose `tee_metadata` log identifies
    the cosig (i.e. matches `ctx.exit_metadata_signer` /
    `ctx.exit_metadata_anchor`), and `ctx.exit_message_hash` is in
    that tx's `tee_exit_message_hashes` log.

    *Justification:* mirrors the impl's `signFinalExit` flow
    (`yarn-project/end-to-end-oxide/src/tee/signer.ts:584-755`):
    the TEE recovers the burn tx from the chained Schnorr cosig's
    metadata anchor + signer, validates that the user-supplied
    `tx_hash` matches the recovered tx, and validates that the
    user-supplied `exit_message_hash` is one of the tx's published
    exit-message-hash log entries. The L1 portal subsequently
    incorporates `tx_hash` into `withdrawal_digest =
    sha256(tx_hash || exit_message_hash)`, which the ECDSA cosig
    binds.

    *Why a Skolem axiom:* the `chained_cosig_burn_tx_witness`
    only delivered an *existential* burn-tx witness. Canonicalizing
    it to `ctx.tx_hash` requires either (i) expanding `EnclaveFinalValid`
    with extra conjuncts (which would ripple through every existing
    consumer of the predicate) or (ii) a Skolem axiom matching
    impl-side validation. We take (ii), following B / C / F / G's
    pattern.

    *Use site:* the trace-level pairwise-distinctness lemma
    (below). With this axiom + `shared_required_nullifier_same_tx`,
    two events sharing an input nullifier have `ctx₁.tx_hash =
    ctx₂.tx_hash`. With G1 (singleton `tee_exit_message_hashes`),
    they share `ctx.exit_message_hash`. With G2's
    `outbox_slot_unique`, they share `(epoch, leafIdx)`. With
    `consumed_outbox` monotonicity (now in `StateAncestor`), the
    second event's premise `consumed_outbox p = false` is violated
    by the first event's earlier consumption — contradiction. -/
axiom enclave_final_canonical_tx_hash :
  ∀ (s : GlobalState) (ctx : FinalCtx),
    EnclaveFinalValid s ctx →
    (s.l2.tx_effects ctx.tx_hash).tee_metadata =
      some (ctx.exit_metadata_signer.1, ctx.exit_metadata_signer.2,
            ctx.exit_metadata_anchor) ∧
    ctx.exit_message_hash ∈
      (s.l2.tx_effects ctx.tx_hash).tee_exit_message_hashes

/-- **`tx_effects` is monotone along `⊑`.**

    *Statement:* once a tx has been committed (its DA-published
    metadata log is non-empty), its `TxEffects` record is preserved
    as the trusted L2 slice evolves.

    *Justification:* committee correctness (§2 (C1)–(C5))
    + the rollup's archive immutability (A4): once a tx is included
    in a block, the block's `tx_effects` are committed into the
    archive root, and (A4) ensures the archive root persists.
    Subsequent `T_l2_block` steps only **add** new tx records; they
    never modify or remove existing ones.

    *Why a Skolem axiom rather than `StateAncestor` extension:*
    integrating `tx_effects` monotonicity into `StateAncestor`
    would require a per-`txh` clause (or, more cleanly, a
    "committed txhs"-set parameter) and would ripple through every
    consumer of `StateAncestor`. The Skolem form keeps the change
    localized; the cost is one new axiom that bundles the spec-side
    consequence of the impl's tx-effects immutability.

    *Use site:* the trace-level pairwise-distinctness theorem
    (below). For two release events r₁, r₂ at distinct
    positions in a trace, when applying `committee_nullifier_uniqueness`
    to derive shared burn tx from shared input nullifier ν, we need
    ν ∈ (l2.tx_effects txh_i).nullifiers at a *common* `l2`. This
    axiom lets us lift either event's `l2` to the trace's lastState
    via `Step.ancestry`, and the input nullifier persists. -/
axiom tx_effects_monotone_along_ancestor :
  ∀ (s' s : GlobalState) (txh : TxHash),
    s' ⊑ s →
    (s'.l2.tx_effects txh).tee_metadata ≠ none →
    s'.l2.tx_effects txh = s.l2.tx_effects txh

/-- **archive Merkle membership at a proven
    root implies archive list membership.**

    *Statement:* in any global state where `r` is a proven archive
    root, any block `β` with a valid Merkle membership proof at `r`
    is in `s.l2.archive` (the committee-built block list).

    *Justification:* the archive list and the proven archive roots
    are dual views of the same committee-controlled L2 archive. The
    list is the actual sequence of committed blocks; the proven
    archive roots are checkpoint commitments. By committee
    correctness (§2 (C1)–(C5)), every Merkle proof at
    a proven root corresponds to a block in the list — otherwise
    the Merkle proof would be a forgery against a proven checkpoint,
    contradicting committee discipline.

    *Why a Skolem axiom rather than a structural definition:*
    integrating the list ↔ Merkle bridge structurally would require
    expanding `proven_archive` and `archive` from independent fields
    of `L2Trusted` into a coupled pair (e.g., a `MerkleizedList` of
    blocks). That refactor would ripple through every consumer of
    `archive` / `proven_archive`. The Skolem axiom keeps the change
    localized.

    *Use site:* the cross-path pre-freeze `T_l1withdraw` ×
    post-freeze `T_recover_notes` lemma below. We use it to extract
    "the burn tx's metadata anchor is in `s_a.l2.archive`" from the
    `EnclaveFinalValid`-derived Merkle membership at the proven
    `ctx.archive_root`, then lift to `s_freeze.l2.archive` via
    archive-list prefix monotonicity along `⊑`, then apply the G3
    `Step.freeze` premise to get archive_contains_block at
    `snap_freeze.archive_root`. -/
axiom archive_contains_block_implies_list_membership :
  ∀ (s : GlobalState) (β : BlockHash) (r : MRoot),
    s.l2.proven_archive r = true →
    archive_contains_block β r →
    β ∈ s.l2.archive

/-- **shared input nullifier
    ⇒ shared burn tx.**

    If a nullifier `ν` appears in two txs' `tee_required_nullifiers`
    logs (in the same trusted L2 slice), the two txs are the same.

    Proof: by `required_nullifiers_in_nullifiers`, `ν` appears in
    both txs' `nullifiers` lists. By `committee_nullifier_uniqueness`
    (C1), distinct txs cannot share an emitted nullifier — so they
    must be the same tx.

    *Use site:* applied at every place we need to thread "two
    release events with overlapping input nullifiers must share an
    underlying burn tx." Combined with the burn-tx-witness extraction
    from Milestones B/C, this is the structural reason the φ injection
    *should* be disjoint — modulo the spec gaps G1 / G2 / G3 above
    which prevent it from being so today. -/
theorem shared_required_nullifier_same_tx
    (l2 : L2Trusted) (txh₁ txh₂ : TxHash) (ν : Nullifier)
    (h₁ : ν ∈ (l2.tx_effects txh₁).tee_required_nullifiers)
    (h₂ : ν ∈ (l2.tx_effects txh₂).tee_required_nullifiers) :
    txh₁ = txh₂ := by
  by_cases hEq : txh₁ = txh₂
  · exact hEq
  · exact (committee_nullifier_uniqueness l2 txh₁ txh₂ ν hEq
            (required_nullifiers_in_nullifiers _ ν h₁)
            (required_nullifiers_in_nullifiers _ ν h₂)).elim

/-- **`Step.recover_notes` ⇒ Legit-chain
    witness with frozen-non-inclusion.**

    From a successful `T_recover_notes` step, deliver:
      * the Noir verifier's existential `s_pre_freeze` state and
        input notes,
      * the existential `snap : FrozenSnap` whose `archive_root`
        matches `fctx.archive_root` (which equals the actual
        `s.portal.freeze`-snap's archive root by the Step premise),
      * `Legit s_pre_freeze` for each input,
      * `inputs.map nullifier_of_note = fctx.nullifiers`,
      * value conservation,
      * `frozen_nullifiers snap ν = false` for each `ν ∈ fctx.nullifiers`.

    This is just `forced_exit_verifier_sound` applied at the
    Step's `h_verifier` + `h_ne_nulls` premises — packaged as a
    Step-keyed helper so cross-path lemmas can extract it without
    re-pattern-matching. -/
theorem Step.recover_notes_input_witness
    {s s' : GlobalState} {fctx : ForcedExitCtx}
    (h_step : Step s (Transition.T_recover_notes fctx) s') :
    ∃ (snap : FrozenSnap) (s_pre_freeze : GlobalState)
      (inputs : List AssertedNote),
      snap.archive_root = fctx.archive_root ∧
      (∀ n' ∈ inputs, Legit s_pre_freeze n') ∧
      inputs.map nullifier_of_note = fctx.nullifiers ∧
      inputs.foldl (fun acc n => acc + n.amount) 0 = fctx.amount ∧
      (∀ ν ∈ fctx.nullifiers, frozen_nullifiers snap ν = false) := by
  cases h_step with
  | recover_notes _ _ _ _ h_ne_nulls _h_unspent _h_ecdsa _h_bindings
                  h_verifier _h_amount =>
    exact forced_exit_verifier_sound fctx.archive_root fctx.amount
      fctx.recipient fctx.nullifiers h_ne_nulls h_verifier

/-- **`T_recover_msg` vs.
    `T_recover_notes`.**

    For any `T_recover_msg` step at state `s_msg`, the burn tx
    `txh_msg` extracted via the operation-context recovery axioms above, and any `T_recover_notes`
    step at state `s_forced` in the same trace (sharing a freeze
    snapshot via `archive_root` coincidence), no input nullifier is
    shared: every `ν ∈ (s_msg.l2.tx_effects txh_msg).tee_required_nullifiers`
    is *not* in `fctx.nullifiers`.

    *Quantification over the burn-tx witness explicitly* (rather than
    via `Classical.choose`): the caller supplies `txh_msg` plus the
    `tee_metadata` witness binding it to `ctx.exit_metadata_*`. This
    matches the shape the `EnclaveFinalValid.burn_tx_witness`
    delivers — the trace-level injection consumes that existential at use-site,
    pulls out the `txh_msg` + `h_meta_msg` pair, and feeds them here.

    *Strategy:*
      - recover_msg side: ν ∈ tee_required_nullifiers of `txh_msg`.
        By the `required_nullifier_frozen_at_anchor`,
        `frozen_nullifiers snap_msg ν = true` for the freeze snap
        the recover_msg step references.
      - recover_notes side: by `forced_exit_verifier_sound` clause
        (iv), `frozen_nullifiers snap_forced ν = false` for every
        `ν ∈ fctx.nullifiers`.
      - Axiom #2 equates the two snaps' `frozen_nullifiers` functions
        via shared `archive_root` (the recover_msg side's
        `ctx.archive_root` matches the recover_notes side's
        `fctx.archive_root` by the trace-level hypothesis;
        `Step.recover_msg`'s `ctx.archive_root = snap.archive_root`
        and `forced_exit_verifier_sound`'s `snap.archive_root = ...`
        wire the rest).
      - `L6_cross_path_disjoint` closes the contradiction.

    *Trace-level scaffolding (deferred to the trace-level layer):* an actual
    trace-level statement requires both events to share a freeze
    snap — true once the trace passes through `T_freeze`, since
    `Step.freeze` is one-shot. `StateAncestor`'s freeze monotonicity threads this via
    `WellFormedTrace`'s freeze-monotonicity (the `freeze` field is
    monotone along `⊑` once set). -/
theorem recover_msg_recover_notes_inputs_disjoint
    (s_msg s_msg' : GlobalState)
    (ctx : FinalCtx) (exit : ExitMsg) (epoch leafIdx : Nat)
    (h_msg : Step s_msg (Transition.T_recover_msg ctx exit epoch leafIdx) s_msg')
    (s_forced s_forced' : GlobalState) (fctx : ForcedExitCtx)
    (h_forced : Step s_forced (Transition.T_recover_notes fctx) s_forced')
    (h_same_archive_root : ctx.archive_root = fctx.archive_root)
    (txh_msg : TxHash) (ν : Nullifier)
    (hν_msg : ν ∈ (s_msg.l2.tx_effects txh_msg).tee_required_nullifiers)
    (h_meta_msg :
        (s_msg.l2.tx_effects txh_msg).tee_metadata =
          some (ctx.exit_metadata_signer.1, ctx.exit_metadata_signer.2,
                ctx.exit_metadata_anchor)) :
    ν ∉ fctx.nullifiers := by
  intro hν_forced
  -- recover_msg side: extract the snap and the frozen-nullifier fact.
  obtain ⟨snap_msg, _txh_msg', _token_msg, _req_nulls_msg, _tee_notes_msg, _exits_msg,
          _h_freeze_msg, h_archive_msg, _h_schnorr_msg, _h_meta_msg, _h_req_msg,
          _h_notes_msg, _h_exits_msg, _h_frozen_msg⟩ :=
    Step.recover_msg_required_nullifiers_frozen h_msg
  -- Pull `archive_contains_block ctx.exit_metadata_anchor snap_msg.archive_root`
  -- via h_archive_msg : ctx.archive_root = snap_msg.archive_root.
  have h_valid_msg : EnclaveFinalValid s_msg ctx := by
    cases h_msg with
    | recover_msg _ _ _ _ _ _ _ _ h_valid _ _ _ _ _ => exact h_valid
  obtain ⟨_, h_archive_block, _, _, _, _⟩ := h_valid_msg
  rw [h_archive_msg] at h_archive_block
  -- Apply the axiom directly to the user-supplied txh_msg + h_meta_msg.
  -- Conclusion: ν ∈ tx.tee_required_nullifiers ⇒ frozen_nullifiers snap_msg ν = true.
  have h_frozen_ν : frozen_nullifiers snap_msg ν = true :=
    required_nullifier_frozen_at_anchor s_msg.l2 snap_msg
      ctx.exit_metadata_anchor ctx.exit_metadata_signer txh_msg
      h_archive_block h_meta_msg ν hν_msg
  -- recover_notes side: extract the unfrozen-nullifier fact.
  obtain ⟨snap_forced, _s_pre_freeze, _inputs, h_archive_forced,
          _h_legit, _h_null_match, _h_amt, h_unfrozen⟩ :=
    Step.recover_notes_input_witness h_forced
  have h_unfrozen_ν : frozen_nullifiers snap_forced ν = false :=
    h_unfrozen ν hν_forced
  -- Axiom #2: same archive_root ⇒ same frozen_nullifiers.
  have h_arch_eq : snap_msg.archive_root = snap_forced.archive_root := by
    rw [← h_archive_msg, h_same_archive_root, ← h_archive_forced]
  have h_fn_eq := frozen_nullifiers_archive_root_unique snap_msg snap_forced h_arch_eq
  -- Conclude: snap_msg's predicate equals snap_forced's, so ν is both
  -- true and false — contradiction via L6_cross_path_disjoint.
  have h_frozen_ν' : frozen_nullifiers snap_forced ν = true := by
    rw [← h_fn_eq]; exact h_frozen_ν
  exact L6_cross_path_disjoint snap_forced ν h_frozen_ν' h_unfrozen_ν

/-- **extracts the OutboxMembership premise from
    a successful `Step.l1withdraw`.** Mirrors
    `Step.l1withdraw_canonical_hash`'s extraction shape. -/
theorem Step.l1withdraw_outbox_membership {s s' : GlobalState}
    {ctx : FinalCtx} {exit : ExitMsg} {epoch leafIdx : Nat}
    (h : Step s (Transition.T_l1withdraw ctx exit epoch leafIdx) s') :
    OutboxMembership ctx.tx_hash exit.message_hash epoch leafIdx := by
  cases h with
  | l1withdraw _ _ _ _ _ _ _ _ _ _ _ h_outbox_mem => exact h_outbox_mem

/-- **extracts the OutboxMembership premise from
    a successful `Step.recover_msg`.** -/
theorem Step.recover_msg_outbox_membership {s s' : GlobalState}
    {ctx : FinalCtx} {exit : ExitMsg} {epoch leafIdx : Nat}
    (h : Step s (Transition.T_recover_msg ctx exit epoch leafIdx) s') :
    OutboxMembership ctx.tx_hash exit.message_hash epoch leafIdx := by
  cases h with
  | recover_msg _ _ _ _ _ _ _ _ _ _ _ _ _ h_outbox_mem => exact h_outbox_mem

/-- **`EnclaveFinalValid` ⇒ canonical
    `(tx_hash, exit_message_hash)` pair pinned to a singleton
    `tee_exit_message_hashes`.**

    Combines `enclave_final_canonical_tx_hash` (axiom #4: the
    `ctx.tx_hash` IS the burn tx, and `ctx.exit_message_hash` is
    in its `tee_exit_message_hashes` log) with
    `tee_exit_message_hashes_max_one` (G1 fix: list length ≤ 1)
    to conclude the burn tx's `tee_exit_message_hashes` is exactly
    `[ctx.exit_message_hash]`.

    *Use site:* same-burn-tx ⇒ same `ctx.exit_message_hash`. -/
theorem enclave_final_exit_msg_singleton
    (s : GlobalState) (ctx : FinalCtx)
    (h : EnclaveFinalValid s ctx) :
    (s.l2.tx_effects ctx.tx_hash).tee_exit_message_hashes = [ctx.exit_message_hash] := by
  obtain ⟨_h_meta, h_in⟩ := enclave_final_canonical_tx_hash s ctx h
  have h_len := tee_exit_message_hashes_max_one (s.l2.tx_effects ctx.tx_hash)
  -- The list has length ≤ 1 and contains ctx.exit_message_hash, so it must
  -- be exactly [ctx.exit_message_hash].
  cases hL : (s.l2.tx_effects ctx.tx_hash).tee_exit_message_hashes with
  | nil =>
      rw [hL] at h_in
      exact absurd h_in (List.not_mem_nil _)
  | cons x rest =>
      rw [hL] at h_len h_in
      -- h_len : (x :: rest).length ≤ 1 ⇒ rest = []
      have h_rest : rest = [] := by
        cases rest with
        | nil => rfl
        | cons _ _ => simp [List.length] at h_len
      subst h_rest
      -- h_in : ctx.exit_message_hash ∈ [x] ⇒ x = ctx.exit_message_hash
      simp at h_in
      rw [h_in]

/-- **same burn tx ⇒ same `ctx.exit_message_hash`.**

    For two `EnclaveFinalValid` instances at the same trusted L2
    slice (e.g. evaluated at a common state), if they reference the
    same `ctx.tx_hash`, then their `ctx.exit_message_hash`s coincide.

    *Proof:* both events have `ctx_i.exit_message_hash` in the
    burn tx's `tee_exit_message_hashes` log
    (`enclave_final_canonical_tx_hash`); the log has length ≤ 1
    (`tee_exit_message_hashes_max_one`); so both message hashes
    equal the singleton entry. -/
theorem same_burn_tx_same_exit_message_hash
    (s_a s_b : GlobalState) (ctx_a ctx_b : FinalCtx)
    (h_valid_a : EnclaveFinalValid s_a ctx_a)
    (h_valid_b : EnclaveFinalValid s_b ctx_b)
    (_h_tx : ctx_a.tx_hash = ctx_b.tx_hash)
    (h_l2 : s_a.l2.tx_effects ctx_a.tx_hash =
            s_b.l2.tx_effects ctx_b.tx_hash) :
    ctx_a.exit_message_hash = ctx_b.exit_message_hash := by
  have h_a := enclave_final_exit_msg_singleton s_a ctx_a h_valid_a
  have h_b := enclave_final_exit_msg_singleton s_b ctx_b h_valid_b
  -- Both events' tee_exit_message_hashes is a singleton with the event's
  -- ctx.exit_message_hash. Same burn tx + same l2 slice ⇒ same singleton ⇒
  -- same ctx.exit_message_hash.
  -- Chain: [ctx_a.exit_message_hash] = (s_a.l2.tx_effects ctx_a.tx_hash).tee_…
  --                                  = (s_b.l2.tx_effects ctx_b.tx_hash).tee_…
  --                                  = [ctx_b.exit_message_hash]
  have h_eq : [ctx_a.exit_message_hash] = [ctx_b.exit_message_hash] := by
    rw [← h_a, h_l2, h_b]
  exact List.cons.inj h_eq |>.1


end Oxide
