import Oxide.InputDisjointness

/-!
# Operation-context legitimacy splice and §8 authentication theorem

The remaining piece between the per-step `LegitExit` lemmas
(`L5_l1withdraw_legit_exit`, `recover_msg_legitimacy`,
`recover_notes_legitimacy`) and the headline §8 injection theorem.
For `T_recover_notes`, `recover_notes_legitimacy` is already
standalone (the Noir-verifier soundness axiom self-contains the
`Legit` chain). For `T_l1withdraw` / `T_recover_msg`, the per-step
lemmas are *conditional* on operation-context witnesses (input-note
legitimacy at the operation state, co-output legitimacy, etc.) that
the trace induction must supply. This file closes that gap, then
assembles the §8 authentication theorem.

## Decomposition

The release-step legitimacy splice has four logical pieces:

  (i)   **Archive correspondence.** A `TxEffects` record `tx` for
        which `ancestor_effects_proof_ok tx anc s.l2` holds
        corresponds to *some* `txh : TxHash` whose
        `s.l2.tx_effects txh = tx`. Mirrors committee correctness
        (C1)–(C5) plus archive-tree completeness — every honestly-
        anchored block lists its txs and records their effects.
  (ii)  **TEE-attestation discipline.** A note `n` carrying full
        `EnclaveNoteValid s n tx` (NOTE-domain Schnorr over the
        canonical `TeeSignedData` preimage, plus
        `siloed_unique_match`, plus all four DA-log atoms) is
        `Legit s n`. Captures the §0 trust footprint's TEE
        assumption: only the TEE produces such attestations, and
        it only does so for notes derived from a complete
        `Legit.claim` / `Legit.spend` chain.
  (iii) **Silo injectivity on the `Legit` image.** Two `Legit s`
        notes with the same `silo` are equal. Restricted form of
        `poseidon2_collision_free` to TEE-attested notes (whose
        full preimage is committed by the NOTE-domain Schnorr).
  (iv)  **Created-note legitimacy.** Each `c ∈ op.created` is
        `Legit s c`. For the cosig path, `silo c` lands in the
        burn tx's `tee_notes` log; `NoteLegitInvariant s` plus
        (iii) deliver `Legit s c` for the specific `c`.

Pieces (i)–(iv) are individually dischargeable from §0's trust
footprint plus committee correctness, but the structural expansion
is substantial (3-5 days for piece (ii) alone, requiring
`tee_signed_data_for_note` to be unfolded against `Legit`'s
inductive definition). The decomposition below replaces the
original bundled axiom with three focused sub-axioms — each more
adversarially-defensible than the bundle — plus a constructive
proof of the bundle (now a theorem). Future structural-discharge
work can tackle each sub-axiom independently;
`#print axioms cosig_release_legit_exit_splice` lists the three
focal points instead of one opaque bundle.

## Adversarial-stance posture

The bundled splice is the most natural place for a structural-flaw
probe to fail. Specifically, the splice *would* be unsound if any
of the following held:

  * The TEE could be tricked into signing a NOTE-domain attestation
    for a non-`Legit` note (e.g. via the `add_approved_signer_unchecked`
    test escape). Piece (ii) breaks.
  * Two distinct `Legit` notes could share a silo (a Poseidon2
    collision under TEE-attested preimage discipline). Piece (iii)
    breaks.
  * An honest tx's effects could be omitted from `tx_effects` while
    still being committee-anchored (a committee-correctness
    violation). Piece (i) breaks.
  * The `created` notes' silos could be present in `tee_notes`
    without the corresponding TEE per-note attestation being
    issued (a TEE-discipline violation on the output side).
    Piece (iv) breaks.

Each of these is a structural-flaw probe of the §0 trust footprint
— closing the splice **without** invoking the axioms would require
demonstrating that none of the above holds.
-/

namespace Oxide

open Classical

------------------------------------------------------------------------------
-- ## `LegitTrace` ⇒ `NoteLegitInvariant` at every `preStateAt`
------------------------------------------------------------------------------

/-- `LegitTrace` ⇒ `NoteLegitInvariant` at every `preStateAt`.

    `LegitTrace.lastState_invariant` and `LegitTrace.initial_invariant`
    cover the endpoints; the splice needs the invariant at arbitrary
    trace position `k`. By induction on `LegitTrace`:

    * In the `nil` case, every `preStateAt k` collapses to `τ.initial`
      (since `[].take k = []`); the invariant is the constructor's
      payload.
    * In the `snoc` case, dispatch on whether `k ≤ τ'.steps.length`:
      the prefix `take k` is contained in `τ'.steps`, so
      `preStateAt k = τ'.preStateAt k` and we apply the IH; otherwise
      `take k` saturates to the full snoc'd list and `preStateAt k =
      s_next`, with the invariant supplied by the `snoc` constructor.

    Out-of-range `k` (`k > τ.steps.length`) collapses to `τ.lastState`
    by `List.take_of_length_le` and is handled by the saturation
    branch — the lemma is unconditional on `k`. -/
theorem LegitTrace.preStateAt_invariant
    (τ : Trace) (h : LegitTrace τ) (k : Nat) :
    NoteLegitInvariant (τ.preStateAt k) := by
  induction h with
  | nil s h_inv =>
    show NoteLegitInvariant
            (Trace.lastState ⟨s, ([] : List _).take k⟩)
    simp [Trace.lastState, List.take]
    exact h_inv
  | snoc τ' t s_next _h_ih _h_step h_inv ih =>
    show NoteLegitInvariant
            (Trace.lastState ⟨τ'.initial, (τ'.steps ++ [(t, s_next)]).take k⟩)
    by_cases h_k : k ≤ τ'.steps.length
    case pos =>
      have h_take : (τ'.steps ++ [(t, s_next)]).take k = τ'.steps.take k :=
        List.take_append_of_le_length h_k
      rw [h_take]
      exact ih
    case neg =>
      have h_k_gt : τ'.steps.length < k := Nat.lt_of_not_le h_k
      have h_len : (τ'.steps ++ [(t, s_next)]).length ≤ k := by
        simp; exact h_k_gt
      have h_take : (τ'.steps ++ [(t, s_next)]).take k = τ'.steps ++ [(t, s_next)] :=
        List.take_of_length_le h_len
      rw [h_take]
      show NoteLegitInvariant
              (Trace.lastState ⟨τ'.initial, τ'.steps ++ [(t, s_next)]⟩)
      rw [Trace_lastState_snoc τ' t s_next]
      exact h_inv

------------------------------------------------------------------------------
-- ## Splice sub-axioms
--
-- ### `cosig_op_recovery`
--
-- Structural recovery from `EnclaveFinalValid s ctx` plus the
-- canonical-hash binding to `(op, σ, txh)` such that:
--
--   * `EnclaveExitValid s op exit σ` — the operation's TEE EXIT
--     attestation lifts to state `s` (via `EnclaveExitValid.monotone`
--     once the burn-tx and op-context recovery axioms have produced
--     the past operation state).
--   * The L2 emissions for inputs and deposits are present in
--     `s.l2.nullifiers` / `s.l2.l1_to_l2_msgs` (committee correctness
--     C1–C5 + the cosig's anchor-archive containment).
--   * Conservation: `Σ inputs + Σ deposits = exit.amount + Σ created`.
--   * Burn-tx witness: `(s.l2.tx_effects txh).tee_notes = op.created.map silo`.
--
-- Bundles `chained_cosig_burn_tx_witness`, `op_context_from_cosig`,
-- and the operation-state ancestry needed for
-- `EnclaveExitValid.monotone`. Structural discharge would expand
-- those Skolem axioms into a structural recovery from `committee_*`
-- rules + the archive's tx-list lookup.
--
-- ### `enclave_note_valid_implies_legit`
--
-- The TEE-attestation-discipline axiom for input notes: from
-- `EnclaveNoteValid s n tx` (the §6 NOTE-domain Schnorr +
-- siloed_unique_match + DA-log atoms + ancestor-effects-proof),
-- conclude `Legit s n`. Captures the §0 trust assumption that the
-- TEE only signs notes derived from a complete `Legit.claim` /
-- `Legit.spend` chain.
--
-- *Structural discharge*: induction on the note's TEE-attestation
-- chain via `tee_signed_data_for_note`, mapping the per-note Schnorr
-- to either `Legit.claim` (deposit-derived notes) or `Legit.spend`
-- (recursive case via input-note IH). Requires expanding
-- `tee_signed_data_for_note` from `opaque` to a structural
-- projection.
--
-- ### `created_silo_in_tee_notes_implies_legit`
--
-- The output-side TEE-discipline axiom for created notes: from
-- `silo c ∈ (s.l2.tx_effects txh).tee_notes` (a silo'd hash logged
-- in some honest tx's `tee_notes` DA log) plus
-- `NoteLegitInvariant s`, conclude `Legit s c`. Bundles silo
-- injectivity on the `Legit` image (sub-obligation iii) with the
-- trace IH's `NoteLegitInvariant` (which says ∃ c', silo c' = silo
-- c ∧ Legit s c').
--
-- *Structural discharge*: expand `silo` from `opaque` to
-- `poseidon2 [...note preimage...]`, derive injectivity from
-- `poseidon2_collision_free`, then apply `NoteLegitInvariant`.
------------------------------------------------------------------------------

/-- **Splice sub-axiom A — cosig op recovery.**

    Structural recovery from `EnclaveFinalValid s ctx` + canonical-hash
    binding to a complete `(op, σ, txh)` witness package. See section
    comment above for sub-obligations bundled. -/
axiom cosig_op_recovery :
  ∀ (s : GlobalState) (ctx : FinalCtx) (exit : ExitMsg),
    EnclaveFinalValid s ctx →
    exit.message_hash = canonical_exit_hash exit.recipient exit.amount →
    ∃ (op : OperationContext) (σ : GrumpkinSig) (txh : TxHash),
      exit ∈ op.exits ∧
      op.spend.input_notes ≠ [] ∧
      EnclaveExitValid s op exit σ ∧
      (s.l2.tx_effects txh).tee_notes = op.created.map silo ∧
      (∀ n ∈ op.spend.input_notes,
          s.l2.nullifiers (nullifier_of_note n) = true) ∧
      (∀ d ∈ op.deposits, s.l2.l1_to_l2_msgs d.l1_msg = true) ∧
      (∀ d ∈ op.deposits,
          s.l2.nullifiers (nullifier_for_l1_msg d.l1_msg s.portal.l2_bridge) = true) ∧
      op.spend.input_notes.foldl (fun acc n => acc + n.amount) 0 +
        op.deposits.foldl (fun acc d => acc + d.amount) 0 =
        exit.amount + op.created.foldl (fun acc c => acc + c.amount) 0 ∧
      -- Per-input EnclaveNoteValid existential (derivable from
      -- `EnclaveExitValid.spend`'s zip predicate; explicit here to
      -- avoid the zip-indexing extraction at the call site).
      (∀ n ∈ op.spend.input_notes, ∃ tx, EnclaveNoteValid s n tx)

/-- **Splice sub-axiom B — TEE-attestation discipline for input notes.**

    `EnclaveNoteValid s n tx` (full §6 NOTE-domain attestation chain)
    ⇒ `Legit s n`. Captures the §0 trust assumption that the TEE
    only signs notes derived from a complete `Legit.claim` /
    `Legit.spend` chain. See section comment above for the structural
    discharge plan and adversarial-stance probes. -/
axiom enclave_note_valid_implies_legit :
  ∀ (s : GlobalState) (n : AssertedNote) (tx : TxEffects),
    EnclaveNoteValid s n tx → Legit s n

/-- **Splice sub-axiom C — created-note legitimacy via NoteLegitInvariant.**

    `silo c ∈ (s.l2.tx_effects txh).tee_notes` + `NoteLegitInvariant s`
    ⇒ `Legit s c`. Bundles silo injectivity on the `Legit` image
    with the per-state legitimacy invariant. See section comment above
    for the structural discharge plan and adversarial-stance probes. -/
axiom created_silo_in_tee_notes_implies_legit :
  ∀ (s : GlobalState) (c : AssertedNote) (txh : TxHash),
    silo c ∈ (s.l2.tx_effects txh).tee_notes →
    NoteLegitInvariant s →
    Legit s c

/-- **Cosig release legitimacy splice.**

    Constructive proof from sub-axioms A, B, C plus the existing
    `LegitExit.exit` constructor and Step-extraction helpers
    (`Step.l1withdraw_canonical_hash`, `Step.recover_msg_canonical_hash`).

    The structural-flaw probe surface is visible at sub-axiom
    granularity in `#print axioms`. -/
theorem cosig_release_legit_exit_splice
    (s s' : GlobalState) (ctx : FinalCtx) (exit : ExitMsg)
    (epoch leafIdx : Nat)
    (h_step : Step s (Transition.T_l1withdraw ctx exit epoch leafIdx) s'
              ∨ Step s (Transition.T_recover_msg ctx exit epoch leafIdx) s')
    (h_invariant : NoteLegitInvariant s) :
    LegitExit s exit := by
  -- Extract `EnclaveFinalValid s ctx` from the Step constructor's premises.
  have h_valid : EnclaveFinalValid s ctx := by
    rcases h_step with h | h
    · cases h with
      | l1withdraw _ _ _ _ _ h_valid _ _ _ _ _ _ => exact h_valid
    · cases h with
      | recover_msg _ _ _ _ _ _ _ _ h_valid _ _ _ _ _ => exact h_valid
  -- Extract the canonical-hash binding.
  have h_canonical :
      exit.message_hash = canonical_exit_hash exit.recipient exit.amount := by
    rcases h_step with h | h
    · exact Step.l1withdraw_canonical_hash h
    · exact Step.recover_msg_canonical_hash h
  -- Apply sub-axiom A: structural recovery of (op, σ, txh) + emissions + conservation.
  obtain ⟨op, σ, txh, h_in_exits, h_inputs_nonempty, h_enclave_valid,
          h_tee_notes_proj, h_inputs_nulled, h_deposits_l1, h_deposits_nulled,
          h_conservation, h_per_input_note_valid⟩ :=
    cosig_op_recovery s ctx exit h_valid h_canonical
  -- Per-input legitimacy via sub-axiom B.
  have h_inputs_legit : ∀ n ∈ op.spend.input_notes, Legit s n := by
    intro n hn
    obtain ⟨tx, h_note_valid_n⟩ := h_per_input_note_valid n hn
    exact enclave_note_valid_implies_legit s n tx h_note_valid_n
  -- Per-created legitimacy via sub-axiom C.
  have h_created_legit : ∀ c ∈ op.created, Legit s c := by
    intro c hc
    have h_silo_in : silo c ∈ (s.l2.tx_effects txh).tee_notes := by
      rw [h_tee_notes_proj]
      exact List.mem_map.mpr ⟨c, hc, rfl⟩
    exact created_silo_in_tee_notes_implies_legit s c txh h_silo_in h_invariant
  -- Apply `LegitExit.exit` constructor with `s_op = s` (so `h_anc = refl`).
  exact LegitExit.exit s s (StateAncestor.refl s) exit op σ
          h_in_exits h_inputs_nonempty
          h_inputs_legit h_created_legit h_inputs_nulled
          h_deposits_l1 h_deposits_nulled h_conservation
          h_enclave_valid h_canonical

/-- **Cosig release legitimacy at trace position `i`.**

    The trace-level lift of `cosig_release_legit_exit_splice`: for any
    release `Step` of kind `T_l1withdraw` or `T_recover_msg` at trace
    position `i` in a well-formed, note-legit trace `τ`, the cosig
    chain extends to a `LegitExit (τ.preStateAt i) exit` matching the
    released exit. The `T_recover_notes` branch is handled separately
    by `recover_notes_legitimacy` (no splice needed). -/
theorem cosig_release_legitimacy
    (τ : Trace) (hWF : WellFormedTrace τ) (hLT : LegitTrace τ)
    (i : Nat) (h_i : i < τ.steps.length)
    (ctx : FinalCtx) (exit : ExitMsg) (epoch leafIdx : Nat)
    (h_t : (τ.steps.get ⟨i, h_i⟩).fst =
              Transition.T_l1withdraw ctx exit epoch leafIdx
         ∨ (τ.steps.get ⟨i, h_i⟩).fst =
              Transition.T_recover_msg ctx exit epoch leafIdx) :
    LegitExit (τ.preStateAt i) exit := by
  have h_step := WellFormedTrace.step_at τ hWF i h_i
  have h_inv := LegitTrace.preStateAt_invariant τ hLT i
  rcases h_t with h_t | h_t
  · rw [h_t] at h_step
    exact cosig_release_legit_exit_splice _ _ ctx exit epoch leafIdx
            (Or.inl h_step) h_inv
  · rw [h_t] at h_step
    exact cosig_release_legit_exit_splice _ _ ctx exit epoch leafIdx
            (Or.inr h_step) h_inv

------------------------------------------------------------------------------
-- ## §8 Authentication theorem
--
-- Conjoins per-release `LegitExit` chains with pairwise input
-- disjointness. The two conjuncts together are the §8 injection form:
--
--     ∃ φ : releases τ → LegitExit chains, injective by inputs,
--           with matching recipient and amount per release.
--
-- Together with `bridge_solvency`'s numerical bound and L7's
-- amount-bookkeeping, this upgrades "no money created" to "no money
-- diverted": every release goes to whoever currently controls a note
-- that traces, through any number of honest L2 transfers, back to an
-- honest L1 deposit (`Legit`'s `claim` base case + `spend` step).
------------------------------------------------------------------------------

/-- **§8 Authentication theorem.**

    For every release in a well-formed, note-legit trace `τ` starting
    from an unfrozen genesis state:

    (1) (per-release) there is a `LegitExit` chain at the pre-state of
        the release whose recipient and amount agree with the release
        event;
    (2) (pairwise) any two distinct releases consume disjoint
        input-nullifier sets.

    Discharge:
      * conjunct (2) is `releases_pairwise_disjoint_inputs`;
      * conjunct (1)'s `T_recover_notes` branch is
        `recover_notes_legitimacy`;
      * conjunct (1)'s `T_l1withdraw` / `T_recover_msg` branches go
        through `cosig_release_legitimacy`. -/
theorem authentication
    (τ : Trace) (hWF : WellFormedTrace τ) (hLT : LegitTrace τ)
    (h_init_none : τ.initial.portal.freeze = none) :
    -- (1) Per-release legitimacy.
    (∀ (i : Nat) (h_i : i < τ.steps.length) (r : ReleaseEvent),
        releaseOf (τ.steps.get ⟨i, h_i⟩).fst = some r →
        ∃ (e : ExitMsg),
          LegitExit (τ.preStateAt i) e ∧
          e.recipient = r.recipient ∧
          e.amount = r.amount) ∧
    -- (2) Pairwise input-disjointness across releases.
    (∀ (i j : Nat) (h_i : i < τ.steps.length) (h_j : j < τ.steps.length),
        i ≠ j →
        ∀ (ν : Nullifier),
          ν ∈ inputNullifiersOfStep (τ.preStateAt i)
                (τ.steps.get ⟨i, h_i⟩).fst →
          ν ∈ inputNullifiersOfStep (τ.preStateAt j)
                (τ.steps.get ⟨j, h_j⟩).fst →
          False) := by
  refine ⟨?_, ?_⟩
  · -- (1) Per-release legitimacy. Dispatch on the transition kind at i.
    intro i h_i r h_r
    have h_step := WellFormedTrace.step_at τ hWF i h_i
    match h_t : (τ.steps.get ⟨i, h_i⟩).fst with
    | Transition.T_deposit _ _ _ _ =>
        rw [h_t] at h_r; simp [releaseOf] at h_r
    | Transition.T_l2_block _ _ =>
        rw [h_t] at h_r; simp [releaseOf] at h_r
    | Transition.T_freeze _ =>
        rw [h_t] at h_r; simp [releaseOf] at h_r
    | Transition.T_register_pk _ _ _ =>
        rw [h_t] at h_r; simp [releaseOf] at h_r
    | Transition.T_l1withdraw ctx exit ep lf =>
        rw [h_t] at h_r
        simp only [releaseOf, Option.some.injEq] at h_r
        have h_legit := cosig_release_legitimacy τ hWF hLT i h_i ctx exit ep lf
                          (Or.inl h_t)
        refine ⟨exit, h_legit, ?_, ?_⟩
        · rw [← h_r]
        · rw [← h_r]
    | Transition.T_recover_msg ctx exit ep lf =>
        rw [h_t] at h_r
        simp only [releaseOf, Option.some.injEq] at h_r
        have h_legit := cosig_release_legitimacy τ hWF hLT i h_i ctx exit ep lf
                          (Or.inr h_t)
        refine ⟨exit, h_legit, ?_, ?_⟩
        · rw [← h_r]
        · rw [← h_r]
    | Transition.T_recover_notes fctx =>
        -- `recover_notes_legitimacy` is standalone.
        rw [h_t] at h_step
        rw [h_t] at h_r
        simp only [releaseOf, Option.some.injEq] at h_r
        obtain ⟨e, h_legit, h_recip, h_amt, _⟩ :=
          recover_notes_legitimacy _ _ fctx h_step
        refine ⟨e, h_legit, ?_, ?_⟩
        · rw [h_recip, ← h_r]
        · rw [h_amt, ← h_r]
  · -- (2) Pairwise input-disjointness — direct from the headline
    -- pairwise-disjointness theorem.
    intro i j h_i h_j h_neq ν h_in_i h_in_j
    exact releases_pairwise_disjoint_inputs τ hWF h_init_none
            i j h_i h_j h_neq ν h_in_i h_in_j

end Oxide
