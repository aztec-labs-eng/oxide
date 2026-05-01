import Oxide.Transitions

/-!
# §9 Per-path lemmas — replay-set monotonicity, claim/spend legitimacy, cosig ⇒ LegitExit

The §9 building blocks consumed by the trace-induction proof of §8:

* **L8a/L8b** — `withdrawals_spent` and `forced_exit_nullifiers_spent`
  replay-set monotonicity (parallel arguments for `T_l1withdraw` and
  `T_recover_notes`).
* **L3** — cross-tx replay impossibility via committee nullifier
  uniqueness.
* **L6a / L6_cross_path_disjoint / L6_partition_disjoint_inputs** —
  recovery monotonicity (`consumed_outbox`) and frozen-tree
  exclusivity between `T_recover_msg` and `T_recover_notes`.
* **`forced_exit_verifier_sound`** — Noir-verifier soundness axiom for
  `FORCED_EXIT_VERIFIER`'s public-input contract.
* **`recover_notes_legitimacy`** — standalone `LegitExit` synthesis
  from a successful `T_recover_notes` step.
* Monotonicity of `Enclave{Claim,Note,Spend,Exit}Valid` and `Legit` /
  `LegitExit` along `⊑`.
* **L1a / L1b** — claim and spend bridges from TEE-attestation success
  to inductive `Legit s n` membership.
* **L5_assemble_legit_exit** + per-Step canonical-hash extractors +
  `L5_l1withdraw_legit_exit` / `recover_msg_legitimacy` — conditional
  cosig ⇒ `LegitExit` lemmas, parameterized over the operation
  context the trace induction must supply.
-/

namespace Oxide

open Classical

------------------------------------------------------------------------------
-- ## §9 L8 — replay-set monotonicity
--
-- Two parallel arguments: one for `withdrawals_spent` (T_l1withdraw),
-- one for `forced_exit_nullifiers_spent` (T_recover_notes).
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
-- `T_recover_msg` is *not* recoverable through `T_recover_notes` —
-- is closed at the Boolean level by `L6_cross_path_disjoint` and at
-- the per-input level by `L6_partition_disjoint_inputs`,
-- conditional on a trace-IH-supplied witness that the recover_msg
-- side's nullifier is in the frozen archive's nullifier tree.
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

/-- **Noir forced-exit verifier soundness contract.**

    The soundness axiom for `FORCED_EXIT_VERIFIER.verify`'s public-input
    contract. If the verifier accepts on public inputs `(archive_root,
    amount, recipient, nullifiers)`, then there exists:

      * a `FrozenSnap` whose archive root matches the claimed
        `archive_root` (i.e., the verifier's `archive_root` corresponds
        to a real freeze snapshot);
      * a "pre-freeze" state `s_pre_freeze` at which the proof was
        soundly generated (the burn-tx nullifier tree at freeze time);
      * a list of source notes `inputs` such that:
        - **(i)**   every input is `Legit s_pre_freeze`;
        - **(ii)**  the inputs' siloed nullifiers exactly match the
                   public-input set `nullifiers`;
        - **(iii)** input amounts sum to `amount` (value conservation);
        - **(iv)**  every nullifier is *non-included* in the frozen
                   archive's nullifier tree (`frozen_nullifiers snap ν =
                   false`) — i.e., the source notes were L2-alive at
                   freeze time, not yet spent.

    The recipient is *not* constrained by the axiom: the Noir circuit's
    recipient binding is circuit-internal (the prover demonstrates
    ownership via NSK and authorizes a specific L1 `recipient` as part
    of the proof's witness; the public input is a pass-through). For
    the §8 injection, the recipient binding is captured by
    `LegitExit.forced`'s `h_recipient : e.recipient = fctx.recipient`
    premise — equivalently, the LegitExit is parameterized by the
    recipient that actually receives the funds.

    Justified by the Noir verifier's EUF-CMA over its public inputs
    (zero-knowledge proof system soundness) — out of proof scope per
    §0. **The Noir circuit does not yet exist in this tree**:
    `FORCED_EXIT_VERIFIER` is integrated as the `IVerifier` interface
    and tests use `MockForcedExitVerifier` (l1-contracts/test/oxide/
    fixtures/MockForcedExitVerifier.sol). The axiom captures the *spec*
    contract that the eventual circuit must satisfy. The impl's
    `signForcedExitFinalization` (signer.ts:801-805) currently checks
    non-inclusion against `operation.anchorBlockHeader.state.partial.
    nullifierTree.root` rather than the frozen archive — the spec is
    the source of truth, the impl must catch up. -/
axiom forced_exit_verifier_sound :
  ∀ (archive_root : MRoot) (amount : Nat) (recipient : EthAddr)
    (nullifiers : List Nullifier),
    nullifiers ≠ [] →
    ForcedExitVerifierAccepts archive_root amount recipient nullifiers →
    ∃ (snap : FrozenSnap) (s_pre_freeze : GlobalState)
      (inputs : List AssertedNote),
      snap.archive_root = archive_root ∧
      (∀ n' ∈ inputs, Legit s_pre_freeze n') ∧
      inputs.map nullifier_of_note = nullifiers ∧
      inputs.foldl (fun acc n => acc + n.amount) 0 = amount ∧
      (∀ ν ∈ nullifiers, frozen_nullifiers snap ν = false)

/-- **L6 (recover_notes legitimacy)** — direct from `forced_exit_verifier_sound`
    + `LegitExit.forced` constructor.

    A successful `T_recover_notes` step at state `s` produces a
    `LegitExit s e` chain whose recipient/amount match the release
    event. The artificial exit message is `{recipient := fctx.recipient,
    amount := fctx.amount, message_hash := canonical_exit_hash …}`
    (the forced exit emits no native L2→L1 message, so the
    `message_hash` is synthesized to satisfy `h_canonical`).

    **Standalone** — unlike `L5_l1withdraw_legit_exit` /
    `recover_msg_legitimacy`, this lemma takes no trace-IH-supplied
    hypotheses. The verifier-soundness axiom self-contains the chain. -/
theorem recover_notes_legitimacy
    (s s_post : GlobalState) (fctx : ForcedExitCtx)
    (h_step : Step s (Transition.T_recover_notes fctx) s_post) :
    ∃ (e : ExitMsg),
      LegitExit s e ∧
      e.recipient = fctx.recipient ∧
      e.amount = fctx.amount ∧
      e.message_hash =
        canonical_exit_hash fctx.recipient fctx.amount := by
  -- Extract the verifier-acceptance witness from the Step.
  -- Pattern positions (10 names — first index `s` is auto-pinned by
  -- unification with the goal's `Step s …`):
  --   _ (=fctx, also unified with the goal), snap, h_freeze, h_archive,
  --   h_ne_nulls, h_unspent, h_ecdsa, h_bindings, h_verifier, h_amount.
  cases h_step with
  | recover_notes _ snap _h_freeze _h_archive _h_ne_nulls _h_unspent
                  _h_ecdsa _h_bindings h_verifier _h_amount =>
    -- Synthesize the exit message: recipient/amount come from fctx,
    -- message_hash is the canonical hash of (recipient, amount).
    refine ⟨{ recipient := fctx.recipient,
              amount := fctx.amount,
              message_hash := canonical_exit_hash fctx.recipient fctx.amount },
            ?_, rfl, rfl, rfl⟩
    -- Apply LegitExit.forced. All bindings are `rfl` because we
    -- constructed the exit message to satisfy them.
    exact LegitExit.forced s _ fctx rfl rfl rfl h_verifier

-- `recover_msg_legitimacy` mirrors `L5_l1withdraw_legit_exit` and
-- depends on `L5_assemble_legit_exit` (defined below in the L5
-- subsection). It is therefore stated and proved after L5 to satisfy
-- forward-reference constraints.

/-- **L6 partition (per-input disjointness)** — combines
    `L6_cross_path_disjoint` (frozen-archive Boolean exclusivity) with
    `forced_exit_verifier_sound` clause (iv) (recover_notes inputs are
    unfrozen) and the recover_msg-side fact that recover_msg inputs
    are L2-spent before freeze (and hence in the frozen archive).

    Statement: any recover_msg input note (whose nullifier was emitted
    before freeze) and any recover_notes input note (whose nullifier
    was *not* emitted before freeze) have distinct siloed nullifiers.
    This is the load-bearing disjointness for §8's injection: φ maps
    recover_msg releases and recover_notes releases to distinct
    `LegitExit` chains because their input notes are necessarily
    distinct.

    **The `recover_msg` side is conditional**: the hypothesis
    `frozen_nullifiers snap (nullifier_of_note n_msg) = true` says
    "this recover_msg input was L2-spent before freeze". Establishing
    this from a `T_recover_msg` step requires modelling that the burn
    tx that emitted the outbox message ran in a pre-freeze epoch
    (its `tx_effects` were committed to the rollup before the freeze
    boundary). That model expansion happens at the trace-induction
    layer.

    **The `recover_notes` side is unconditional**: clause (iv) of
    `forced_exit_verifier_sound` directly gives `frozen_nullifiers snap
    ν = false` for every nullifier in the verifier's public input. -/
theorem L6_partition_disjoint_inputs :
    ∀ (snap : FrozenSnap) (n_msg n_forced : AssertedNote),
      frozen_nullifiers snap (nullifier_of_note n_msg) = true →
      frozen_nullifiers snap (nullifier_of_note n_forced) = false →
      nullifier_of_note n_msg ≠ nullifier_of_note n_forced := by
  intros snap n_msg n_forced h_in h_out h_eq
  apply L6_cross_path_disjoint snap (nullifier_of_note n_msg) h_in
  rw [h_eq]
  exact h_out

/-- **L6 partition** — composes the per-input disjointness above into
    a usable building block for §8's injection.

    For any pair `(release_msg, release_forced)` of post-freeze
    releases (one via `T_recover_msg`, one via `T_recover_notes`),
    given:
      * the recover_msg's underlying source-note nullifier is in the
        frozen archive (provided by the trace-IH at use-site, since
        the burn tx emitted before freeze);
      * the recover_notes's nullifier-set membership (extracted from
        `forced_exit_verifier_sound` clause (iv));
    the two releases have *distinct* identifiers — the recover_msg's
    identifier is `byOutbox epoch leafIdx`, the recover_notes's is
    `byNullifiers ν₀..ν_n`, and per-path `L8a` / `L6a` already prevent
    intra-path replay. Cross-path uniqueness follows from
    `L6_partition_disjoint_inputs`.

    The full §8 partition statement (the injection from post-freeze
    releases to disjoint `LegitExit` chains) is assembled at the
    trace-induction layer once each release is visited in order. -/
theorem L6_partition :
    ∀ (snap : FrozenSnap) (n_msg n_forced : AssertedNote),
      frozen_nullifiers snap (nullifier_of_note n_msg) = true →
      frozen_nullifiers snap (nullifier_of_note n_forced) = false →
      nullifier_of_note n_msg ≠ nullifier_of_note n_forced :=
  L6_partition_disjoint_inputs

------------------------------------------------------------------------------
-- ## §9 L1a / L1b — claim and spend bridges
--
-- L1 splits into two sub-lemmas mirroring the (claim) / (spend) arms
-- of `Legit` (§7). Together with `Legit.monotone` along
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

/-- Helper: `EnclaveClaimValid` is monotone along `⊑`. The state-dependence
    is solely through `s.portal.l2_bridge`, which is invariant along `⊑`. -/
theorem EnclaveClaimValid.monotone
    (s' s : GlobalState) (ci : ClaimInputs) (h_anc : s' ⊑ s)
    (h : EnclaveClaimValid s' ci) : EnclaveClaimValid s ci := by
  obtain ⟨_, _, _, _, _, _, _, _, _, h_bridge⟩ := h_anc
  obtain ⟨h_amt, h_req, h_membership⟩ := h
  refine ⟨h_amt, ?_, h_membership⟩
  rw [← h_bridge]; exact h_req

/-- Helper: `EnclaveNoteValid` is monotone along `⊑`. The only
    state-dependent atom is `ancestor_effects_proof_ok`, lifted via its
    monotonicity axiom. -/
theorem EnclaveNoteValid.monotone
    (s' s : GlobalState) (n : AssertedNote) (tx : TxEffects)
    (h_anc : s' ⊑ s) (h : EnclaveNoteValid s' n tx) : EnclaveNoteValid s n tx := by
  obtain ⟨h_eff, h_silo_match, h_logs_tee, h_logs_req, h_logs_meta, h_sig_v⟩ := h
  exact ⟨ancestor_effects_proof_monotone s' s _ _ h_anc h_eff,
         h_silo_match, h_logs_tee, h_logs_req, h_logs_meta, h_sig_v⟩

/-- Helper: `EnclaveSpendValid` is monotone along `⊑`. Each
    state-dependent conjunct lifts via its respective monotonicity:
    `EnclaveNoteValid` (which threads `ancestor_effects_proof_monotone`),
    `ancestor_chain_monotone`, and `enclave_pk_registered_monotone`. -/
theorem EnclaveSpendValid.monotone
    (s' s : GlobalState) (sp : SpendInputs)
    (h_anc : s' ⊑ s) (h : EnclaveSpendValid s' sp) : EnclaveSpendValid s sp := by
  obtain ⟨h_len, h_addr, h_nsk, h_note_valid, h_chain, h_pk_reg⟩ := h
  refine ⟨h_len, h_addr, h_nsk, ?_, ?_, ?_⟩
  · intro p hp
    exact EnclaveNoteValid.monotone s' s _ _ h_anc (h_note_valid p hp)
  · intro n' hn'
    exact ancestor_chain_monotone s' s _ _ h_anc (h_chain n' hn')
  · intro n' hn'
    exact enclave_pk_registered_monotone s' s _ _ h_anc (h_pk_reg n' hn')

/-- Helper: `EnclaveExitValid` is monotone along `⊑`. Mirrors
    `EnclaveSpendValid.monotone`'s shape, with one new ingredient:
    `tee_sign_exit_ok` reads `s.portal.l2_bridge` (the L1 bridge's
    paired AssertedToken contract address). `⊑` guarantees
    `s'.portal.l2_bridge = s.portal.l2_bridge` (one-shot init field;
    `StateAncestor`'s last clause), so the Schnorr-cosig predicate
    transfers by direct rewrite. -/
theorem EnclaveExitValid.monotone
    (s' s : GlobalState) (op : OperationContext)
    (e : ExitMsg) (σ : GrumpkinSig)
    (h_anc : s' ⊑ s) (h : EnclaveExitValid s' op e σ) :
    EnclaveExitValid s op e σ := by
  obtain ⟨h_archive, h_proven, h_msgs, h_nulls, h_tee, h_w, h_fe, h_co, h_freeze_anc, h_bridge⟩ := h_anc
  obtain ⟨h_spend, h_cons, h_sig, h_pk_reg⟩ := h
  refine ⟨?_, h_cons, ?_, ?_⟩
  · exact EnclaveSpendValid.monotone s' s op.spend
            ⟨h_archive, h_proven, h_msgs, h_nulls, h_tee, h_w, h_fe, h_co, h_freeze_anc, h_bridge⟩
            h_spend
  · -- `tee_sign_exit_ok` reads `s.portal.l2_bridge`; `⊑` pins it.
    rw [← h_bridge]; exact h_sig
  · exact enclave_pk_registered_monotone s' s _ _
            ⟨h_archive, h_proven, h_msgs, h_nulls, h_tee, h_w, h_fe, h_co, h_freeze_anc, h_bridge⟩
            h_pk_reg

/-- §7 monotonicity of `Legit` along `⊑`.

    Lifts `Legit s' n` to `Legit s n` when `s' ⊑ s`. Required for L1b's
    inductive step: the input notes have `Legit` witnesses at some
    ancestor `s'`, but the conclusion is at the (later) state `s`.

    Proof: case analysis on `Legit s' n` (no recursion required — the
    `spend` arm threads its existing deep ancestor `s_inner ⊑ s'`
    through transitivity to obtain `s_inner ⊑ s`, and re-emits the same
    `h_inputs_legit` witnesses unchanged).

    * `Legit.claim` case: the L1L2-msg fact lifts via `⊑`'s
      `l1_to_l2_msgs` clause; the deposit-nullifier fact lifts via
      `⊑`'s `nullifiers` clause plus `l2_bridge` invariance; the
      `EnclaveClaimValid` body lifts via `EnclaveClaimValid.monotone`.
      Re-emit `Legit.claim` at `s`.

    * `Legit.spend` case: the IH-free trick — `Legit.spend` already
      carries `h_inputs_legit : ∀ n' ∈ inputs, Legit s_inner n'`
      witnessed at the deep ancestor `s_inner ⊑ s'`. Since
      `s_inner ⊑ s` by transitivity, we keep `s_inner` as the
      ancestor in the re-emitted `Legit.spend s s_inner ...`. The
      nullifier-emission and deposit-l1 facts lift via the respective
      `⊑` clauses; the signature body via `EnclaveSpendValid.monotone`. -/
theorem Legit.monotone :
    ∀ (s' s : GlobalState) (n : AssertedNote),
      s' ⊑ s → Legit s' n → Legit s n := by
  intro s' s n h_anc h_legit
  -- Decompose h_anc once for repeated use.
  obtain ⟨h_archive, h_proven, h_msgs, h_nulls, h_tee, h_w, h_fe, h_co, h_freeze_anc, h_bridge⟩ := h_anc
  cases h_legit with
  | claim _ _ m secret h_msg h_amt h_null h_stealth h_claim =>
    -- Lift the L1L2-msg / nullifier / claim-validity facts to `s`.
    have h_msg' : s.l2.l1_to_l2_msgs m = true := h_msgs m h_msg
    have h_null' : s.l2.nullifiers (nullifier_for_l1_msg m s.portal.l2_bridge)
                     = true := by
      rw [← h_bridge]; exact h_nulls _ h_null
    have h_claim' : ∃ ci : ClaimInputs,
                      EnclaveClaimValid s ci ∧
                      ci.l1_msg = m ∧
                      ci.required_nullifier =
                        nullifier_for_l1_msg m s.portal.l2_bridge ∧
                      ci.amount = n.amount ∧
                      ci.required_nullifier ∈
                        (tee_signed_data_for_note n).required_nullifiers ∧
                      silo n ∈ (tee_signed_data_for_note n).tee_notes := by
      obtain ⟨ci, hValid, h_l1_msg, h_req_null, h_amt_ci, h_in_req, h_in_tee⟩ :=
        h_claim
      refine ⟨ci, EnclaveClaimValid.monotone s' s ci ⟨h_archive, h_proven, h_msgs,
                  h_nulls, h_tee, h_w, h_fe, h_co, h_freeze_anc, h_bridge⟩ hValid,
              h_l1_msg, ?_, h_amt_ci, h_in_req, h_in_tee⟩
      rw [← h_bridge]; exact h_req_null
    exact Legit.claim s n m secret h_msg' h_amt h_null' h_stealth h_claim'
  | spend _ s_inner h_anc_inner _ inputs deposits h_ne
          h_inputs_legit h_inputs_nulled h_deposits_l1 h_deposits_nulled h_sig =>
    -- Chain ancestry: s_inner ⊑ s' ⊑ s ⇒ s_inner ⊑ s by transitivity.
    have h_inner_to_s : s_inner ⊑ s :=
      StateAncestor.trans s_inner s' s h_anc_inner
        ⟨h_archive, h_proven, h_msgs, h_nulls, h_tee, h_w, h_fe, h_co, h_freeze_anc, h_bridge⟩
    -- Lift the nullifier / deposit facts to `s`.
    have h_inputs_nulled' : ∀ n' ∈ inputs,
                              s.l2.nullifiers (nullifier_of_note n') = true := by
      intro n' hn'; exact h_nulls _ (h_inputs_nulled n' hn')
    have h_deposits_l1' : ∀ d ∈ deposits, s.l2.l1_to_l2_msgs d = true := by
      intro d hd; exact h_msgs _ (h_deposits_l1 d hd)
    have h_deposits_nulled' : ∀ d ∈ deposits,
                                s.l2.nullifiers
                                  (nullifier_for_l1_msg d s.portal.l2_bridge)
                                  = true := by
      intro d hd; rw [← h_bridge]; exact h_nulls _ (h_deposits_nulled d hd)
    have h_sig' : ∃ sp : SpendInputs,
                    sp.input_notes = inputs ∧
                    EnclaveSpendValid s sp ∧
                    (∀ n' ∈ inputs,
                       nullifier_of_note n' ∈
                         (tee_signed_data_for_note n).required_nullifiers) ∧
                    (∀ d ∈ deposits,
                       nullifier_for_l1_msg d s.portal.l2_bridge ∈
                         (tee_signed_data_for_note n).required_nullifiers) ∧
                    silo n ∈ (tee_signed_data_for_note n).tee_notes := by
      obtain ⟨sp, h_inputs_eq, h_valid, h_inputs_nbind,
              h_deposits_nbind, h_silo_n⟩ := h_sig
      refine ⟨sp, h_inputs_eq,
              EnclaveSpendValid.monotone s' s sp
                ⟨h_archive, h_proven, h_msgs, h_nulls, h_tee, h_w, h_fe, h_co, h_freeze_anc, h_bridge⟩
                h_valid,
              h_inputs_nbind, ?_, h_silo_n⟩
      intro d hd
      rw [← h_bridge]
      exact h_deposits_nbind d hd
    exact Legit.spend s s_inner h_inner_to_s n inputs deposits h_ne
            h_inputs_legit h_inputs_nulled' h_deposits_l1' h_deposits_nulled'
            h_sig'

/-- §7 monotonicity of `LegitExit` along `⊑`.

    Lifts `LegitExit s' e` to `LegitExit s e` when `s' ⊑ s`. Required
    for L5 (cosig ⇒ `LegitExit`): a `T_l1withdraw` step at `s` has a
    legitimacy witness rooted at some operation-level state
    `s_op ⊑ s`, but the constructed `LegitExit` will be reported at
    `s` (the post-step state) for the §8 trace induction.

    Proof: same shape as `Legit.monotone` — case analysis on the
    single `exit` constructor. The deep ancestor `s_inner ⊑ s'` chains
    to `s_inner ⊑ s` by transitivity; we keep `s_inner` as the
    ancestor in the re-emitted `LegitExit.exit`. Lift componentwise:

      * input legitimacy (`h_inputs_legit : ∀ n' ∈ ..., Legit s_inner n'`)
        is preserved unchanged at `s_inner`;
      * co-output legitimacy (`h_created_legit : ∀ c, Legit s' c`) lifts
        to `Legit s c` via `Legit.monotone`;
      * input/deposit nullifier-emission lifts via `⊑`'s `nullifiers`
        clause;
      * deposit-l1 lifts via `⊑`'s `l1_to_l2_msgs` clause; the
        `nullifier_for_l1_msg` factor lifts via `⊑`'s `l2_bridge`
        invariance plus the `nullifiers` clause;
      * `EnclaveExitValid` lifts via `EnclaveExitValid.monotone`;
      * `h_canonical` and `h_conservation` are state-independent. -/
theorem LegitExit.monotone :
    ∀ (s' s : GlobalState) (e : ExitMsg),
      s' ⊑ s → LegitExit s' e → LegitExit s e := by
  intro s' s e h_anc h_legit_exit
  -- Decompose `h_anc` once for repeated use; reconstruct on each call
  -- site that needs the full `⊑` (mirrors `Legit.monotone`'s style).
  obtain ⟨h_archive, h_proven, h_msgs, h_nulls, h_tee, h_w, h_fe, h_co, h_freeze_anc, h_bridge⟩ := h_anc
  cases h_legit_exit with
  | exit s_inner h_anc_inner _ op_ctx σ h_in_exits h_ne
         h_inputs_legit h_created_legit h_inputs_nulled
         h_deposits_l1 h_deposits_nulled h_cons h_enclave_valid h_canonical =>
    -- Chain ancestry: `s_inner ⊑ s' ⊑ s ⇒ s_inner ⊑ s`.
    have h_inner_to_s : s_inner ⊑ s :=
      StateAncestor.trans s_inner s' s h_anc_inner
        ⟨h_archive, h_proven, h_msgs, h_nulls, h_tee, h_w, h_fe, h_co, h_freeze_anc, h_bridge⟩
    -- Co-output legitimacy: lift each `Legit s' c` to `Legit s c`.
    have h_created_legit' : ∀ c ∈ op_ctx.created, Legit s c := by
      intro c hc
      exact Legit.monotone s' s c
              ⟨h_archive, h_proven, h_msgs, h_nulls, h_tee, h_w, h_fe, h_co, h_freeze_anc, h_bridge⟩
              (h_created_legit c hc)
    -- Input nullifier-emission: lift via `⊑`'s `nullifiers` clause.
    have h_inputs_nulled' : ∀ n' ∈ op_ctx.spend.input_notes,
                              s.l2.nullifiers (nullifier_of_note n') = true := by
      intro n' hn'; exact h_nulls _ (h_inputs_nulled n' hn')
    -- Deposit-l1: lift via `⊑`'s `l1_to_l2_msgs` clause.
    have h_deposits_l1' : ∀ d ∈ op_ctx.deposits,
                            s.l2.l1_to_l2_msgs d.l1_msg = true := by
      intro d hd; exact h_msgs _ (h_deposits_l1 d hd)
    -- Deposit-nullifier: nullifier-set lift + `l2_bridge` invariance.
    have h_deposits_nulled' : ∀ d ∈ op_ctx.deposits,
                                s.l2.nullifiers
                                  (nullifier_for_l1_msg d.l1_msg s.portal.l2_bridge)
                                  = true := by
      intro d hd
      rw [← h_bridge]
      exact h_nulls _ (h_deposits_nulled d hd)
    -- `EnclaveExitValid`: lift via the dedicated monotonicity helper.
    have h_enclave_valid' : EnclaveExitValid s op_ctx e σ :=
      EnclaveExitValid.monotone s' s op_ctx e σ
        ⟨h_archive, h_proven, h_msgs, h_nulls, h_tee, h_w, h_fe, h_co, h_freeze_anc, h_bridge⟩
        h_enclave_valid
    -- Re-emit `LegitExit.exit` at `s` with the lifted witnesses.
    exact LegitExit.exit s s_inner h_inner_to_s e op_ctx σ h_in_exits h_ne
            h_inputs_legit h_created_legit' h_inputs_nulled'
            h_deposits_l1' h_deposits_nulled' h_cons h_enclave_valid'
            h_canonical
  | forced _ fctx h_recipient h_amount h_canonical h_verifier =>
    -- The `forced` constructor's premises are entirely state-independent
    -- (recipient/amount/canonical bindings + verifier acceptance — none
    -- of these read `s.l2` or `s.portal`). Re-emit at the larger state.
    exact LegitExit.forced s e fctx h_recipient h_amount h_canonical h_verifier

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
  intro s ci σ h_sign n secret h_amt h_l1_msg h_null h_in_req h_in_tee h_stealth
  -- spec_e_sign_claim s ci = some _ ⇒ EnclaveClaimValid s ci, by definition
  -- of `spec_e_sign_claim` (the `if-then-else` over `EnclaveClaimValid`).
  have h_valid : EnclaveClaimValid s ci := by
    unfold spec_e_sign_claim at h_sign
    by_cases h : EnclaveClaimValid s ci
    · exact h
    · simp [h] at h_sign
  obtain ⟨h_amt_v, h_req_v, h_membership⟩ := h_valid
  -- Apply Legit.claim with `m := ci.l1_msg`, `secret := secret`. The
  -- constructor's premises:
  --   h_msg     := h_l1_msg
  --   h_amt     := ci.l1_msg.amount = ci.amount = n.amount  (h_amt_v.trans h_amt.symm)
  --   h_null    := h_null with `ci.required_nullifier` rewritten via h_req_v
  --   h_stealth := h_stealth
  --   h_claim   := ⟨ci, ...⟩
  refine Legit.claim s n ci.l1_msg secret h_l1_msg ?_ ?_ h_stealth ?_
  · exact h_amt_v.trans h_amt.symm
  · rw [← h_req_v]; exact h_null
  · exact ⟨ci, ⟨h_amt_v, h_req_v, h_membership⟩, rfl, h_req_v, h_amt.symm,
           h_in_req, h_in_tee⟩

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
  intro s s' sp σ h_anc h_sign h_ne h_inputs_legit h_inputs_nulled n
        h_inputs_nbind h_silo
  -- Extract EnclaveSpendValid s sp from spec_e_sign_note's `some` output.
  have h_valid : EnclaveSpendValid s sp := by
    unfold spec_e_sign_note at h_sign
    by_cases h : EnclaveSpendValid s sp
    · exact h
    · simp [h] at h_sign
  -- Apply Legit.spend with deposits = []. The deposit-side conjuncts
  -- (h_deposits_l1, h_deposits_nulled, and the deposit-nullifier
  -- binding inside h_sig) are vacuously true over the empty list.
  refine Legit.spend s s' h_anc n sp.input_notes [] h_ne h_inputs_legit
    h_inputs_nulled ?_ ?_ ?_
  · intro d hd; cases hd
  · intro d hd; cases hd
  · refine ⟨sp, rfl, h_valid, h_inputs_nbind, ?_, h_silo⟩
    intro d hd; cases hd

------------------------------------------------------------------------------
-- ## §9 L5 — cosig ⇒ LegitExit
--
-- L5 is the bridge from "successful `T_l1withdraw` step" to "`LegitExit`
-- chain exists". The proof has three structural pieces:
--
--   (A) **Schnorr-preimage extraction.** From `EnclaveFinalValid s ctx`
--       (a premise of `Step.l1withdraw`), unfold `tee_sign_exit_chained_ok`
--       to recover the canonical `TeeSignedData{EXIT, …}` preimage's
--       fields `(token, req_nulls, tee_notes, exits)`. Direct unfolding;
--       Schnorr unforgeability + Poseidon2 collision-freeness then pin
--       them as the *unique* fields the secret key paired to
--       `ctx.exit_metadata_signer` could have signed.
--
--   (B) **ECDSA-signer extraction.** From `verify_ecdsa ctx.signer_addr
--       (exit_final_digest …) ctx.ecdsa_sig`, conclude via
--       `ecdsa_unforgeable` (A1e) that some secp256k1 secret key whose
--       address is `ctx.signer_addr` produced the signature, and
--       `ecrecover` of the digest returns `ctx.signer_addr`. (The
--       sha256-collision-resistance binding from `ExitFinalDigest` to
--       `(archive_root, withdrawal_digest, message_hash)` is then a
--       single `sha256_collision_free` step at use-site.)
--
--   (C) **`LegitExit` assembly.** Given the operation context `op` (its
--       existence is what (A) provides up to the existential), input
--       and co-output legitimacy at some operation state `s_op`,
--       nullifier emissions in the post-step state, conservation, the
--       Step-1 `EnclaveExitValid s_op op exit σ` witness, and the
--       canonical-hash binding `exit.message_hash =
--       canonical_exit_hash exit.recipient exit.amount`, apply the
--       `LegitExit.exit` constructor.
--
-- L5 is **not** standalone: parts (A) and (B) are pure extractions out
-- of `EnclaveFinalValid`, but (C) requires *input legitimacy* at the
-- operation state (`Legit s_op n'` for each input note), which only
-- the §8 trace induction can supply — by the IH, every note ever
-- created in the trace was made `Legit` at its creation state, and
-- `Legit.monotone` lifts that to the operation state.
--
-- We therefore expose L5 as a *conditional* lemma `L5_l1withdraw_legit_exit`
-- that takes the trace-IH-provided witnesses as hypotheses (input
-- legitimacy, co-output legitimacy, L2-state emissions, conservation,
-- canonical-hash binding, and the operation-context object itself).
-- The trace induction (in `BridgeSolvency.lean` / `Authentication.lean`)
-- discharges those hypotheses, via additional model expansion (the
-- burn tx's `tx_effects` carry `oxideTeeRequiredNullifiers` /
-- `oxideTeeNotes` / `oxideTeeMetadata` / `oxideTeeExitMessageHashes`
-- private logs from which the operation context's input notes /
-- created notes / deposits are recovered; §11).
--
-- DESIGN.md:244 / §6 lines 297-310 are the spec source for the
-- chained-cosig + ECDSA chain that L5 unwinds.
------------------------------------------------------------------------------

/-- (A) **Schnorr-preimage extraction.** `EnclaveFinalValid` carries a
    `tee_sign_exit_chained_ok` conjunct that unfolds to an existential
    over the canonical EXIT-domain preimage's per-operation fields.
    Direct projection — no axiom invoked. -/
theorem EnclaveFinalValid.exit_chained_preimage
    (s : GlobalState) (ctx : FinalCtx)
    (h : EnclaveFinalValid s ctx) :
    ∃ (token : Field) (req_nulls : List Nullifier)
      (tee_notes : List Field) (exits : List Hash),
      tee_sign_exit_ok ctx.exit_metadata_anchor token ctx.exit_message_hash
                       req_nulls tee_notes exits ctx.exit_metadata_signer
                       ctx.exit_sig := by
  obtain ⟨_h_proven, _h_arch, h_chained, _h_pk, _h_ecdsa, _h_bindings⟩ := h
  -- `tee_sign_exit_chained_ok` *is* this existential by definition.
  exact h_chained

/-- (B) **ECDSA-signer extraction.** `EnclaveFinalValid` carries
    `verify_ecdsa ctx.signer_addr (exit_final_digest …) ctx.ecdsa_sig`;
    `ecdsa_unforgeable` (A1e) is a biconditional, so the forward
    direction yields: there exists a secp256k1 secret key whose
    derived address is `ctx.signer_addr` and whose `ecrecover` over the
    digest returns `ctx.signer_addr`. -/
theorem EnclaveFinalValid.ecdsa_signer_recovered
    (s : GlobalState) (ctx : FinalCtx)
    (h : EnclaveFinalValid s ctx) :
    ∃ sk : Secp256k1Scalar,
      ecrecover (exit_final_digest ctx.archive_root
                                   (withdrawal_digest ctx.tx_hash
                                                      ctx.exit_message_hash)
                                   ctx.exit_message_hash)
                ctx.ecdsa_sig = ctx.signer_addr ∧
      derive_secp sk = ctx.signer_addr := by
  obtain ⟨_, _, _, _, h_ecdsa, _⟩ := h
  exact (ecdsa_unforgeable _ _ _).mp h_ecdsa

/-- (C) **`LegitExit` assembly.** Pure `LegitExit.exit` constructor
    application: given an operation context `op` plus input legitimacy
    (at `s_op`), co-output legitimacy (also at `s_op`), L2-state
    nullifier emissions / inbox-membership at `s_op`, conservation, the
    `EnclaveExitValid s_op op exit σ` witness, and the canonical-hash
    binding `exit.message_hash = canonical_exit_hash exit.recipient
    exit.amount`, conclude `LegitExit s_op exit`.

    Reflexive ancestry (`s_op ⊑ s_op`) is used as the inner ancestor;
    `LegitExit.monotone` then lifts the conclusion to any later state
    `s ⊒ s_op` if needed by the caller. -/
theorem L5_assemble_legit_exit
    (s_op : GlobalState) (op : OperationContext) (exit : ExitMsg)
    (σ : GrumpkinSig)
    (h_in_exits : exit ∈ op.exits)
    (h_inputs_nonempty : op.spend.input_notes ≠ [])
    (h_inputs_legit : ∀ n' ∈ op.spend.input_notes, Legit s_op n')
    (h_created_legit : ∀ c ∈ op.created, Legit s_op c)
    (h_inputs_nulled :
        ∀ n' ∈ op.spend.input_notes,
          s_op.l2.nullifiers (nullifier_of_note n') = true)
    (h_deposits_l1 : ∀ d ∈ op.deposits, s_op.l2.l1_to_l2_msgs d.l1_msg = true)
    (h_deposits_nulled :
        ∀ d ∈ op.deposits,
          s_op.l2.nullifiers
            (nullifier_for_l1_msg d.l1_msg s_op.portal.l2_bridge) = true)
    (h_conservation :
        op.spend.input_notes.foldl (fun acc n => acc + n.amount) 0 +
          op.deposits.foldl (fun acc d => acc + d.amount) 0 =
          exit.amount + op.created.foldl (fun acc c => acc + c.amount) 0)
    (h_enclave_valid : EnclaveExitValid s_op op exit σ)
    (h_canonical : exit.message_hash =
                     canonical_exit_hash exit.recipient exit.amount) :
    LegitExit s_op exit :=
  LegitExit.exit s_op s_op (StateAncestor.refl s_op) exit op σ
    h_in_exits h_inputs_nonempty
    h_inputs_legit h_created_legit h_inputs_nulled
    h_deposits_l1 h_deposits_nulled h_conservation
    h_enclave_valid h_canonical

/-- Extract the canonical-hash binding from a successful `T_l1withdraw`
    step. Discharges `LegitExit.exit`'s `h_canonical` premise
    structurally: the binding is enforced by the L1 portal's `withdraw`
    flow, captured as a constructor premise on `Step.l1withdraw`.

    Pattern positions in the case (11 names — first `s` is auto-pinned
    by unification with the goal's `Step s …`):
      ctx', exit', epoch', leafIdx' (4 explicit args, all unified
      with the goal), then the 7 premises in order: h_freeze,
      h_valid, h_eq, h_replay, h_outbox, h_amount, **h_canonical**. -/
theorem Step.l1withdraw_canonical_hash {s s' : GlobalState}
    {ctx : FinalCtx} {exit : ExitMsg} {epoch leafIdx : Nat}
    (h : Step s (Transition.T_l1withdraw ctx exit epoch leafIdx) s') :
    exit.message_hash = canonical_exit_hash exit.recipient exit.amount := by
  cases h with
  | l1withdraw _ _ _ _ _ _ _ _ _ _ h_canonical _ => exact h_canonical

/-- Same canonical-hash extraction for `T_recover_msg`. The
    `withdrawPendingMessage` (post-freeze recovery) flow performs the
    identical content-hash recomputation as `withdraw`, so the binding
    holds for `Step.recover_msg` too.

    Pattern positions (13 names): ctx', exit', epoch', leafIdx',
    snap' (5 explicit), then 8 premises: h_freeze, h_epoch,
    h_archive, h_valid, h_eq, h_outbox, h_amount, **h_canonical**. -/
theorem Step.recover_msg_canonical_hash {s s' : GlobalState}
    {ctx : FinalCtx} {exit : ExitMsg} {epoch leafIdx : Nat}
    (h : Step s (Transition.T_recover_msg ctx exit epoch leafIdx) s') :
    exit.message_hash = canonical_exit_hash exit.recipient exit.amount := by
  cases h with
  | recover_msg _ _ _ _ _ _ _ _ _ _ _ _ h_canonical _ => exact h_canonical

/-- L5 (cosig ⇒ `LegitExit`) — main conditional theorem.

    A successful `T_l1withdraw` step at state `s_pre` with cosig context
    `ctx`, plus the trace-IH-provided witnesses for the operation
    context (`op`), the operation state (`s_op ⊑ s`), the input/co-output
    legitimacy at `s_op`, the L2-state emissions at `s_op`, conservation,
    and the operation-level `EnclaveExitValid`, produces a
    `LegitExit s_op exit` chain whose amount and recipient match the
    release event extracted from this step.

    The match is definitional: `releaseOf (T_l1withdraw ctx exit epoch
    leafIdx) = some {recipient := exit.recipient, amount := exit.amount,
    …}`, so `exit.recipient` and `exit.amount` *are* the release
    event's recipient and amount. (The released-to address is
    `exit.recipient` (the user's L1 address recovered from the L2→L1
    message preimage), not `ctx.signer_addr` (the TEE's L1 address that
    co-signs `ExitFinalDigest`).)

    The `Step` premise carries the **canonical-hash binding**
    structurally: the L1 portal enforces `exit.message_hash =
    canonical_exit_hash exit.recipient exit.amount` via its `withdraw`
    flow, recovered here via `Step.l1withdraw_canonical_hash`. Hence
    `h_canonical` is no longer a free input — it is *discharged* by
    the Step premise. -/
theorem L5_l1withdraw_legit_exit
    (s_pre s : GlobalState) (ctx : FinalCtx) (exit : ExitMsg)
    (epoch leafIdx : Nat) (op : OperationContext) (s_op : GlobalState)
    (σ : GrumpkinSig)
    (h_step : Step s_pre (Transition.T_l1withdraw ctx exit epoch leafIdx) s)
    (h_anc : s_op ⊑ s)
    (h_in_exits : exit ∈ op.exits)
    (h_inputs_nonempty : op.spend.input_notes ≠ [])
    (h_inputs_legit : ∀ n' ∈ op.spend.input_notes, Legit s_op n')
    (h_created_legit : ∀ c ∈ op.created, Legit s_op c)
    (h_inputs_nulled :
        ∀ n' ∈ op.spend.input_notes,
          s_op.l2.nullifiers (nullifier_of_note n') = true)
    (h_deposits_l1 : ∀ d ∈ op.deposits, s_op.l2.l1_to_l2_msgs d.l1_msg = true)
    (h_deposits_nulled :
        ∀ d ∈ op.deposits,
          s_op.l2.nullifiers
            (nullifier_for_l1_msg d.l1_msg s_op.portal.l2_bridge) = true)
    (h_conservation :
        op.spend.input_notes.foldl (fun acc n => acc + n.amount) 0 +
          op.deposits.foldl (fun acc d => acc + d.amount) 0 =
          exit.amount + op.created.foldl (fun acc c => acc + c.amount) 0)
    (h_enclave_valid : EnclaveExitValid s_op op exit σ) :
    s_op ⊑ s ∧
      LegitExit s_op exit ∧
      (releaseOf (Transition.T_l1withdraw ctx exit epoch leafIdx)
        = some { path := ReleasePath.l1withdraw,
                 recipient := exit.recipient,
                 amount := exit.amount,
                 identifier := ReleaseIdentifier.byDigest
                   (exit_final_digest ctx.archive_root
                      (withdrawal_digest ctx.tx_hash exit.message_hash)
                      exit.message_hash) }) := by
  -- Discharge `h_canonical` from the Step premise.
  have h_canonical := Step.l1withdraw_canonical_hash h_step
  refine ⟨h_anc, ?_, ?_⟩
  · exact L5_assemble_legit_exit s_op op exit σ h_in_exits h_inputs_nonempty
            h_inputs_legit h_created_legit h_inputs_nulled
            h_deposits_l1 h_deposits_nulled h_conservation
            h_enclave_valid h_canonical
  · -- `releaseOf` is definitional on `T_l1withdraw`.
    rfl

/-- **L6 (recover_msg legitimacy)** — mirrors `L5_l1withdraw_legit_exit`,
    just at `s_pre_freeze` instead of at the post-step state. Defined
    here, after L5, because it depends on `L5_assemble_legit_exit`.

    The TEE EXIT-Schnorr cosig flow is shared between `T_l1withdraw`
    (pre-freeze) and `T_recover_msg` (post-freeze, reading the same
    `EnclaveFinalValid` from the chained Schnorr at `snap.archive_root`).
    The L2 burn tx that produced the outbox message ran *before* the
    freeze, so its source-note nullifiers are emitted in
    `s_pre_freeze.l2.nullifiers` (the frozen L2 state). The LegitExit
    chain is anchored at `s_pre_freeze` accordingly.

    **Conditional** on the trace-IH-supplied witnesses (operation
    context, input/co-output legitimacy at `s_pre_freeze`, L2-state
    emissions at `s_pre_freeze`, conservation, `EnclaveExitValid` at
    `s_pre_freeze`) — same shape as `L5_l1withdraw_legit_exit`.

    The canonical-hash binding `exit.message_hash = canonical_exit_hash
    exit.recipient exit.amount` is **discharged** by the Step premise
    via `Step.recover_msg_canonical_hash`, so it is no longer a free
    input here. -/
theorem recover_msg_legitimacy
    (s_pre s : GlobalState) (ctx : FinalCtx) (exit : ExitMsg)
    (epoch leafIdx : Nat) (op : OperationContext) (s_pre_freeze : GlobalState)
    (σ : GrumpkinSig)
    (h_step : Step s_pre (Transition.T_recover_msg ctx exit epoch leafIdx) s)
    (h_anc : s_pre_freeze ⊑ s)
    (h_in_exits : exit ∈ op.exits)
    (h_inputs_nonempty : op.spend.input_notes ≠ [])
    (h_inputs_legit : ∀ n' ∈ op.spend.input_notes, Legit s_pre_freeze n')
    (h_created_legit : ∀ c ∈ op.created, Legit s_pre_freeze c)
    (h_inputs_nulled :
        ∀ n' ∈ op.spend.input_notes,
          s_pre_freeze.l2.nullifiers (nullifier_of_note n') = true)
    (h_deposits_l1 :
        ∀ d ∈ op.deposits, s_pre_freeze.l2.l1_to_l2_msgs d.l1_msg = true)
    (h_deposits_nulled :
        ∀ d ∈ op.deposits,
          s_pre_freeze.l2.nullifiers
            (nullifier_for_l1_msg d.l1_msg s_pre_freeze.portal.l2_bridge) = true)
    (h_conservation :
        op.spend.input_notes.foldl (fun acc n => acc + n.amount) 0 +
          op.deposits.foldl (fun acc d => acc + d.amount) 0 =
          exit.amount + op.created.foldl (fun acc c => acc + c.amount) 0)
    (h_enclave_valid : EnclaveExitValid s_pre_freeze op exit σ) :
    s_pre_freeze ⊑ s ∧
      LegitExit s_pre_freeze exit ∧
      releaseOf (Transition.T_recover_msg ctx exit epoch leafIdx) =
        some { path := ReleasePath.recover_msg,
               recipient := exit.recipient,
               amount := exit.amount,
               identifier := ReleaseIdentifier.byOutbox epoch leafIdx } := by
  -- Discharge `h_canonical` from the Step premise.
  have h_canonical := Step.recover_msg_canonical_hash h_step
  refine ⟨h_anc, ?_, ?_⟩
  · exact L5_assemble_legit_exit s_pre_freeze op exit σ h_in_exits h_inputs_nonempty
            h_inputs_legit h_created_legit h_inputs_nulled
            h_deposits_l1 h_deposits_nulled h_conservation
            h_enclave_valid h_canonical
  · rfl

end Oxide
