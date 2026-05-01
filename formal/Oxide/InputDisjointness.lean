import Oxide.BridgeSolvency

/-!
# Pairwise input-nullifier disjointness — per-Step pairs and the trace-level theorem

Lifts the §8 numerical bound (`bridge_solvency`) toward the
**injection form**: for any two distinct release events in a
well-formed trace, their underlying input-nullifier sets are
disjoint.

## Structure

Two distinct release events r₁, r₂ in trace τ have **disjoint
input nullifier sets**. The proof decomposes by transition-kind
pair:

* **Same-path `T_l1withdraw` / `T_recover_msg` pair**: shared input
  nullifier ν ⇒ shared burn tx (`shared_required_nullifier_same_tx`,
  plus `tx_effects_monotone_along_ancestor` to lift effects to a
  common state). Shared burn tx ⇒ shared `ctx.exit_message_hash`
  (`tee_exit_message_hashes_max_one` +
  `enclave_final_canonical_tx_hash`). Shared
  `(ctx.tx_hash, ctx.exit_message_hash)` ⇒ shared
  `(epoch, leafIdx)` (`outbox_slot_unique` + the `OutboxMembership`
  premise on `Step.l1withdraw` / `Step.recover_msg`). For `r₁`
  happening before `r₂` in the trace,
  `s'_1.consumed_outbox (epoch, leafIdx) = true` after `r₁` (per
  `applyL1Withdraw` / `applyRecoverMsg`), and this persists to
  `r₂`'s pre-state via `consumed_outbox` monotonicity in
  `StateAncestor`. But `r₂`'s constructor premise requires
  `consumed_outbox (epoch, leafIdx) = false`, contradiction.

* **Cross-path `T_recover_msg` / `T_recover_notes` pair**:
  `recover_msg_recover_notes_inputs_disjoint`.

* **Same-path `T_recover_notes` pair**: shared nullifier ν in both
  `fctx_i.nullifiers` ⇒ both events would record ν in
  `forced_exit_nullifiers_spent`; L8b
  (`forced_exit_nullifiers_spent` monotonicity) blocks the second.

* **Cross-path `T_l1withdraw` / `T_recover_notes` pair (pre-freeze
  vs. post-freeze)**: pre-freeze `T_l1withdraw` burn tx's
  `tee_required_nullifiers` are in `s_1.l2.tx_effects ctx_1.tx_hash`.
  The freeze captures `s_freeze.l2.archive`, so the burn tx's
  metadata anchor is in `snap.archive_root`. By
  `required_nullifier_frozen_at_anchor`, the burn tx's required
  nullifiers are in the frozen tree. By
  `forced_exit_verifier_sound` clause (iv), the recover_notes
  inputs are NOT in the frozen tree. Contradiction via
  `frozen_nullifiers_archive_root_unique`.

## Trust footprint

`#print axioms releases_pairwise_disjoint_inputs` lists all the
axioms invoked:
  - Distinctness foundations: `required_nullifiers_in_nullifiers`,
    `frozen_nullifiers_archive_root_unique`,
    `tee_exit_message_hashes_max_one`,
    `enclave_final_canonical_tx_hash`,
    `tx_effects_monotone_along_ancestor`, `outbox_slot_unique`.
  - Cosig recovery + frozen-tree binding:
    `chained_cosig_burn_tx_witness`, `op_context_from_cosig`,
    `required_nullifier_frozen_at_anchor`.
  - Model: `committee_nullifier_uniqueness`,
    `forced_exit_verifier_sound`.
  - Lean core: `propext`, `Quot.sound`.

`bridge_solvency` (the numerical form) is unchanged: still `propext
+ Quot.sound` only. The injection form's axioms are additional, not
replacing.
-/

namespace Oxide

open Classical

/-- Same-path `T_l1withdraw` pairwise input disjointness.

    Given two `T_l1withdraw` Steps with `step_a` happening at state
    `s_a` and `step_b` happening at a later state `s_b ⊒ s_a'`
    (i.e. `step_b`'s pre-state is at-or-after `step_a`'s post-state),
    if both events share an input nullifier `ν` (in their respective
    burn txs' `tee_required_nullifiers`), derive contradiction.

    The full chain (per the section comment above):
    shared ν → shared burn tx → shared `ctx.exit_message_hash` →
    shared `(epoch, leafIdx)` → contradiction with `consumed_outbox`
    monotonicity. -/
theorem step_pair_l1withdraw_disjoint_inputs
    {s_a s_a' s_b s_b' : GlobalState}
    {ctx_a : FinalCtx} {exit_a : ExitMsg} {epoch_a leafIdx_a : Nat}
    {ctx_b : FinalCtx} {exit_b : ExitMsg} {epoch_b leafIdx_b : Nat}
    (h_step_a : Step s_a (Transition.T_l1withdraw ctx_a exit_a epoch_a leafIdx_a) s_a')
    (h_step_b : Step s_b (Transition.T_l1withdraw ctx_b exit_b epoch_b leafIdx_b) s_b')
    -- step_a happens before step_b in the trace
    (h_anc : s_a' ⊑ s_b)
    (ν : Nullifier)
    (h_ν_a : ν ∈ (s_a.l2.tx_effects ctx_a.tx_hash).tee_required_nullifiers)
    (h_ν_b : ν ∈ (s_b.l2.tx_effects ctx_b.tx_hash).tee_required_nullifiers) :
    False := by
  -- Extract the EnclaveFinalValid + OutboxMembership + consumed_outbox
  -- pre-state guard from each Step.
  have h_valid_a : EnclaveFinalValid s_a ctx_a := by
    cases h_step_a with
    | l1withdraw _ _ _ _ _ h_valid _ _ _ _ _ _ => exact h_valid
  have h_valid_b : EnclaveFinalValid s_b ctx_b := by
    cases h_step_b with
    | l1withdraw _ _ _ _ _ h_valid _ _ _ _ _ _ => exact h_valid
  have h_eq_a : ctx_a.exit_message_hash = exit_a.message_hash := by
    cases h_step_a with
    | l1withdraw _ _ _ _ _ _ h_eq _ _ _ _ _ => exact h_eq
  have h_eq_b : ctx_b.exit_message_hash = exit_b.message_hash := by
    cases h_step_b with
    | l1withdraw _ _ _ _ _ _ h_eq _ _ _ _ _ => exact h_eq
  have h_outbox_a := Step.l1withdraw_outbox_membership h_step_a
  have h_outbox_b := Step.l1withdraw_outbox_membership h_step_b
  have h_consumed_b : s_b.portal.consumed_outbox (epoch_b, leafIdx_b) = false := by
    cases h_step_b with
    | l1withdraw _ _ _ _ _ _ _ _ h_outbox _ _ _ => exact h_outbox
  -- Establish ancestry from s_a to s_b: s_a ⊑ s_a' ⊑ s_b ⇒ s_a ⊑ s_b.
  have h_anc_full : s_a ⊑ s_b :=
    StateAncestor.trans s_a s_a' s_b (Step.ancestry h_step_a) h_anc
  -- Lift event a's burn-tx data from s_a to s_b via tx_effects monotonicity.
  -- The cosig pins `(s_a.l2.tx_effects ctx_a.tx_hash).tee_metadata = some …`,
  -- which is non-empty, hence the entire TxEffects record persists.
  obtain ⟨h_meta_a, h_in_a⟩ := enclave_final_canonical_tx_hash s_a ctx_a h_valid_a
  have h_meta_some : (s_a.l2.tx_effects ctx_a.tx_hash).tee_metadata ≠ none := by
    rw [h_meta_a]; exact Option.some_ne_none _
  have h_tx_eq : s_a.l2.tx_effects ctx_a.tx_hash = s_b.l2.tx_effects ctx_a.tx_hash :=
    tx_effects_monotone_along_ancestor s_a s_b ctx_a.tx_hash h_anc_full h_meta_some
  -- ν is in s_b.l2.tx_effects ctx_a.tx_hash via h_tx_eq.
  have h_ν_a' : ν ∈ (s_b.l2.tx_effects ctx_a.tx_hash).tee_required_nullifiers := by
    rw [← h_tx_eq]; exact h_ν_a
  -- Same nullifier in two txs at s_b.l2 ⇒ same TxHash by G's foundational lemma.
  have h_tx_hash_eq : ctx_a.tx_hash = ctx_b.tx_hash :=
    shared_required_nullifier_same_tx s_b.l2 ctx_a.tx_hash ctx_b.tx_hash ν
      h_ν_a' h_ν_b
  -- Same TxHash + tx_effects coincides at s_b ⇒ same exit_message_hash via G1.
  have h_l2_match :
      s_a.l2.tx_effects ctx_a.tx_hash = s_b.l2.tx_effects ctx_b.tx_hash := by
    rw [h_tx_eq, h_tx_hash_eq]
  have h_exit_msg_eq : ctx_a.exit_message_hash = ctx_b.exit_message_hash :=
    same_burn_tx_same_exit_message_hash s_a s_b ctx_a ctx_b
      h_valid_a h_valid_b h_tx_hash_eq h_l2_match
  -- Now both OutboxMembership instances have same (tx_hash, exit_msg_hash);
  -- by G2's outbox_slot_unique, same (epoch, leafIdx).
  have h_outbox_a' :
      OutboxMembership ctx_b.tx_hash ctx_b.exit_message_hash epoch_a leafIdx_a := by
    rw [← h_eq_a] at h_outbox_a
    rw [h_tx_hash_eq, h_exit_msg_eq] at h_outbox_a
    exact h_outbox_a
  have h_outbox_b' :
      OutboxMembership ctx_b.tx_hash ctx_b.exit_message_hash epoch_b leafIdx_b := by
    rw [← h_eq_b] at h_outbox_b
    exact h_outbox_b
  have h_slot_eq : (epoch_a, leafIdx_a) = (epoch_b, leafIdx_b) :=
    outbox_slot_unique ctx_b.tx_hash ctx_b.exit_message_hash
      epoch_a leafIdx_a epoch_b leafIdx_b h_outbox_a' h_outbox_b'
  -- After step_a, s_a'.consumed_outbox (epoch_a, leafIdx_a) = true.
  have h_consumed_a' : s_a'.portal.consumed_outbox (epoch_a, leafIdx_a) = true := by
    cases h_step_a with
    | l1withdraw _ _ _ _ _ _ _ _ _ _ _ _ =>
      -- s_a' = applyL1Withdraw s_a ctx_a exit_a epoch_a leafIdx_a
      -- s_a'.consumed_outbox (epoch_a, leafIdx_a) is set to true by the apply.
      show (if (epoch_a, leafIdx_a) = (epoch_a, leafIdx_a) then true
            else s_a.portal.consumed_outbox (epoch_a, leafIdx_a)) = true
      rw [if_pos rfl]
  -- Lift to s_b via consumed_outbox monotonicity (now in StateAncestor).
  obtain ⟨_, _, _, _, _, _, _, h_co_anc, _⟩ := h_anc
  have h_consumed_b' : s_b.portal.consumed_outbox (epoch_a, leafIdx_a) = true :=
    h_co_anc (epoch_a, leafIdx_a) h_consumed_a'
  -- But step_b's premise says s_b.consumed_outbox (epoch_b, leafIdx_b) = false.
  -- Combined with h_slot_eq, contradiction.
  rw [h_slot_eq] at h_consumed_b'
  rw [h_consumed_b] at h_consumed_b'
  exact Bool.noConfusion h_consumed_b'

/-- **same-path `T_recover_msg` pairwise input
    disjointness.** Mechanical adaptation of
    `step_pair_l1withdraw_disjoint_inputs`: the constructor positions
    differ (recover_msg has 14 names vs. l1withdraw's 12), the apply
    function is `applyRecoverMsg` instead of `applyL1Withdraw`, and
    the outbox-membership extractor is
    `Step.recover_msg_outbox_membership`. The chain is otherwise
    identical: shared ν → shared burn tx → shared `ctx.exit_message_hash`
    → shared `(epoch, leafIdx)` → contradiction with `consumed_outbox`
    monotonicity. -/
theorem step_pair_recover_msg_disjoint_inputs
    {s_a s_a' s_b s_b' : GlobalState}
    {ctx_a : FinalCtx} {exit_a : ExitMsg} {epoch_a leafIdx_a : Nat}
    {ctx_b : FinalCtx} {exit_b : ExitMsg} {epoch_b leafIdx_b : Nat}
    (h_step_a : Step s_a (Transition.T_recover_msg ctx_a exit_a epoch_a leafIdx_a) s_a')
    (h_step_b : Step s_b (Transition.T_recover_msg ctx_b exit_b epoch_b leafIdx_b) s_b')
    (h_anc : s_a' ⊑ s_b)
    (ν : Nullifier)
    (h_ν_a : ν ∈ (s_a.l2.tx_effects ctx_a.tx_hash).tee_required_nullifiers)
    (h_ν_b : ν ∈ (s_b.l2.tx_effects ctx_b.tx_hash).tee_required_nullifiers) :
    False := by
  have h_valid_a : EnclaveFinalValid s_a ctx_a := by
    cases h_step_a with
    | recover_msg _ _ _ _ _ _ _ _ h_valid _ _ _ _ _ => exact h_valid
  have h_valid_b : EnclaveFinalValid s_b ctx_b := by
    cases h_step_b with
    | recover_msg _ _ _ _ _ _ _ _ h_valid _ _ _ _ _ => exact h_valid
  have h_eq_a : ctx_a.exit_message_hash = exit_a.message_hash := by
    cases h_step_a with
    | recover_msg _ _ _ _ _ _ _ _ _ h_eq _ _ _ _ => exact h_eq
  have h_eq_b : ctx_b.exit_message_hash = exit_b.message_hash := by
    cases h_step_b with
    | recover_msg _ _ _ _ _ _ _ _ _ h_eq _ _ _ _ => exact h_eq
  have h_outbox_a := Step.recover_msg_outbox_membership h_step_a
  have h_outbox_b := Step.recover_msg_outbox_membership h_step_b
  have h_consumed_b : s_b.portal.consumed_outbox (epoch_b, leafIdx_b) = false := by
    cases h_step_b with
    | recover_msg _ _ _ _ _ _ _ _ _ _ h_outbox _ _ _ => exact h_outbox
  have h_anc_full : s_a ⊑ s_b :=
    StateAncestor.trans s_a s_a' s_b (Step.ancestry h_step_a) h_anc
  obtain ⟨h_meta_a, _h_in_a⟩ := enclave_final_canonical_tx_hash s_a ctx_a h_valid_a
  have h_meta_some : (s_a.l2.tx_effects ctx_a.tx_hash).tee_metadata ≠ none := by
    rw [h_meta_a]; exact Option.some_ne_none _
  have h_tx_eq : s_a.l2.tx_effects ctx_a.tx_hash = s_b.l2.tx_effects ctx_a.tx_hash :=
    tx_effects_monotone_along_ancestor s_a s_b ctx_a.tx_hash h_anc_full h_meta_some
  have h_ν_a' : ν ∈ (s_b.l2.tx_effects ctx_a.tx_hash).tee_required_nullifiers := by
    rw [← h_tx_eq]; exact h_ν_a
  have h_tx_hash_eq : ctx_a.tx_hash = ctx_b.tx_hash :=
    shared_required_nullifier_same_tx s_b.l2 ctx_a.tx_hash ctx_b.tx_hash ν
      h_ν_a' h_ν_b
  have h_l2_match :
      s_a.l2.tx_effects ctx_a.tx_hash = s_b.l2.tx_effects ctx_b.tx_hash := by
    rw [h_tx_eq, h_tx_hash_eq]
  have h_exit_msg_eq : ctx_a.exit_message_hash = ctx_b.exit_message_hash :=
    same_burn_tx_same_exit_message_hash s_a s_b ctx_a ctx_b
      h_valid_a h_valid_b h_tx_hash_eq h_l2_match
  have h_outbox_a' :
      OutboxMembership ctx_b.tx_hash ctx_b.exit_message_hash epoch_a leafIdx_a := by
    rw [← h_eq_a] at h_outbox_a
    rw [h_tx_hash_eq, h_exit_msg_eq] at h_outbox_a
    exact h_outbox_a
  have h_outbox_b' :
      OutboxMembership ctx_b.tx_hash ctx_b.exit_message_hash epoch_b leafIdx_b := by
    rw [← h_eq_b] at h_outbox_b
    exact h_outbox_b
  have h_slot_eq : (epoch_a, leafIdx_a) = (epoch_b, leafIdx_b) :=
    outbox_slot_unique ctx_b.tx_hash ctx_b.exit_message_hash
      epoch_a leafIdx_a epoch_b leafIdx_b h_outbox_a' h_outbox_b'
  have h_consumed_a' : s_a'.portal.consumed_outbox (epoch_a, leafIdx_a) = true := by
    cases h_step_a with
    | recover_msg _ _ _ _ _ _ _ _ _ _ _ _ _ _ =>
      -- s_a' = applyRecoverMsg s_a exit_a epoch_a leafIdx_a
      show (if (epoch_a, leafIdx_a) = (epoch_a, leafIdx_a) then true
            else s_a.portal.consumed_outbox (epoch_a, leafIdx_a)) = true
      rw [if_pos rfl]
  obtain ⟨_, _, _, _, _, _, _, h_co_anc, _⟩ := h_anc
  have h_consumed_b' : s_b.portal.consumed_outbox (epoch_a, leafIdx_a) = true :=
    h_co_anc (epoch_a, leafIdx_a) h_consumed_a'
  rw [h_slot_eq] at h_consumed_b'
  rw [h_consumed_b] at h_consumed_b'
  exact Bool.noConfusion h_consumed_b'

/-- **cross-path `T_l1withdraw` × `T_recover_msg`
    pairwise input disjointness.** Same chain as the same-path
    cases — both event constructors share the OutboxMembership +
    consumed_outbox semantics, so the cross-path argument is
    structurally identical. -/
theorem step_pair_l1withdraw_recover_msg_disjoint_inputs
    {s_a s_a' s_b s_b' : GlobalState}
    {ctx_a : FinalCtx} {exit_a : ExitMsg} {epoch_a leafIdx_a : Nat}
    {ctx_b : FinalCtx} {exit_b : ExitMsg} {epoch_b leafIdx_b : Nat}
    (h_step_a : Step s_a (Transition.T_l1withdraw ctx_a exit_a epoch_a leafIdx_a) s_a')
    (h_step_b : Step s_b (Transition.T_recover_msg ctx_b exit_b epoch_b leafIdx_b) s_b')
    (h_anc : s_a' ⊑ s_b)
    (ν : Nullifier)
    (h_ν_a : ν ∈ (s_a.l2.tx_effects ctx_a.tx_hash).tee_required_nullifiers)
    (h_ν_b : ν ∈ (s_b.l2.tx_effects ctx_b.tx_hash).tee_required_nullifiers) :
    False := by
  have h_valid_a : EnclaveFinalValid s_a ctx_a := by
    cases h_step_a with
    | l1withdraw _ _ _ _ _ h_valid _ _ _ _ _ _ => exact h_valid
  have h_valid_b : EnclaveFinalValid s_b ctx_b := by
    cases h_step_b with
    | recover_msg _ _ _ _ _ _ _ _ h_valid _ _ _ _ _ => exact h_valid
  have h_eq_a : ctx_a.exit_message_hash = exit_a.message_hash := by
    cases h_step_a with
    | l1withdraw _ _ _ _ _ _ h_eq _ _ _ _ _ => exact h_eq
  have h_eq_b : ctx_b.exit_message_hash = exit_b.message_hash := by
    cases h_step_b with
    | recover_msg _ _ _ _ _ _ _ _ _ h_eq _ _ _ _ => exact h_eq
  have h_outbox_a := Step.l1withdraw_outbox_membership h_step_a
  have h_outbox_b := Step.recover_msg_outbox_membership h_step_b
  have h_consumed_b : s_b.portal.consumed_outbox (epoch_b, leafIdx_b) = false := by
    cases h_step_b with
    | recover_msg _ _ _ _ _ _ _ _ _ _ h_outbox _ _ _ => exact h_outbox
  have h_anc_full : s_a ⊑ s_b :=
    StateAncestor.trans s_a s_a' s_b (Step.ancestry h_step_a) h_anc
  obtain ⟨h_meta_a, _h_in_a⟩ := enclave_final_canonical_tx_hash s_a ctx_a h_valid_a
  have h_meta_some : (s_a.l2.tx_effects ctx_a.tx_hash).tee_metadata ≠ none := by
    rw [h_meta_a]; exact Option.some_ne_none _
  have h_tx_eq : s_a.l2.tx_effects ctx_a.tx_hash = s_b.l2.tx_effects ctx_a.tx_hash :=
    tx_effects_monotone_along_ancestor s_a s_b ctx_a.tx_hash h_anc_full h_meta_some
  have h_ν_a' : ν ∈ (s_b.l2.tx_effects ctx_a.tx_hash).tee_required_nullifiers := by
    rw [← h_tx_eq]; exact h_ν_a
  have h_tx_hash_eq : ctx_a.tx_hash = ctx_b.tx_hash :=
    shared_required_nullifier_same_tx s_b.l2 ctx_a.tx_hash ctx_b.tx_hash ν
      h_ν_a' h_ν_b
  have h_l2_match :
      s_a.l2.tx_effects ctx_a.tx_hash = s_b.l2.tx_effects ctx_b.tx_hash := by
    rw [h_tx_eq, h_tx_hash_eq]
  have h_exit_msg_eq : ctx_a.exit_message_hash = ctx_b.exit_message_hash :=
    same_burn_tx_same_exit_message_hash s_a s_b ctx_a ctx_b
      h_valid_a h_valid_b h_tx_hash_eq h_l2_match
  have h_outbox_a' :
      OutboxMembership ctx_b.tx_hash ctx_b.exit_message_hash epoch_a leafIdx_a := by
    rw [← h_eq_a] at h_outbox_a
    rw [h_tx_hash_eq, h_exit_msg_eq] at h_outbox_a
    exact h_outbox_a
  have h_outbox_b' :
      OutboxMembership ctx_b.tx_hash ctx_b.exit_message_hash epoch_b leafIdx_b := by
    rw [← h_eq_b] at h_outbox_b
    exact h_outbox_b
  have h_slot_eq : (epoch_a, leafIdx_a) = (epoch_b, leafIdx_b) :=
    outbox_slot_unique ctx_b.tx_hash ctx_b.exit_message_hash
      epoch_a leafIdx_a epoch_b leafIdx_b h_outbox_a' h_outbox_b'
  have h_consumed_a' : s_a'.portal.consumed_outbox (epoch_a, leafIdx_a) = true := by
    cases h_step_a with
    | l1withdraw _ _ _ _ _ _ _ _ _ _ _ _ =>
      show (if (epoch_a, leafIdx_a) = (epoch_a, leafIdx_a) then true
            else s_a.portal.consumed_outbox (epoch_a, leafIdx_a)) = true
      rw [if_pos rfl]
  obtain ⟨_, _, _, _, _, _, _, h_co_anc, _⟩ := h_anc
  have h_consumed_b' : s_b.portal.consumed_outbox (epoch_a, leafIdx_a) = true :=
    h_co_anc (epoch_a, leafIdx_a) h_consumed_a'
  rw [h_slot_eq] at h_consumed_b'
  rw [h_consumed_b] at h_consumed_b'
  exact Bool.noConfusion h_consumed_b'

/-- **same-path `T_recover_notes` pairwise input
    disjointness.**

    Distinct `T_recover_notes` events sharing a nullifier ν is
    contradictory: the first event records ν in
    `forced_exit_nullifiers_spent` (per `applyRecoverNotes`); the
    monotonicity of that replay set along `⊑` (encoded in
    `StateAncestor`) carries it to the second event's pre-state;
    but the second event's premise demands
    `forced_exit_nullifiers_spent ν = false` for every ν in its
    nullifier list — contradiction. -/
theorem step_pair_recover_notes_disjoint_inputs
    {s_a s_a' s_b s_b' : GlobalState}
    {fctx_a fctx_b : ForcedExitCtx}
    (h_step_a : Step s_a (Transition.T_recover_notes fctx_a) s_a')
    (h_step_b : Step s_b (Transition.T_recover_notes fctx_b) s_b')
    (h_anc : s_a' ⊑ s_b)
    (ν : Nullifier)
    (h_ν_a : ν ∈ fctx_a.nullifiers)
    (h_ν_b : ν ∈ fctx_b.nullifiers) :
    False := by
  -- Step.recover_notes premise (5th of 9 premises): ∀ ν ∈ fctx.nullifiers,
  -- s.portal.forced_exit_nullifiers_spent ν = false.
  have h_unspent_b : s_b.portal.forced_exit_nullifiers_spent ν = false := by
    cases h_step_b with
    | recover_notes _ _ _ _ _ h_unspent _ _ _ _ => exact h_unspent ν h_ν_b
  -- After applyRecoverNotes, fctx_a.nullifiers entries are recorded as true.
  have h_spent_a' : s_a'.portal.forced_exit_nullifiers_spent ν = true := by
    cases h_step_a with
    | recover_notes _ _ _ _ _ _ _ _ _ _ =>
      show (if ν ∈ fctx_a.nullifiers then true
            else s_a.portal.forced_exit_nullifiers_spent ν) = true
      rw [if_pos h_ν_a]
  -- Lift to s_b via forced_exit_nullifiers_spent monotonicity.
  obtain ⟨_, _, _, _, _, _, h_fe_anc, _, _⟩ := h_anc
  have h_spent_b : s_b.portal.forced_exit_nullifiers_spent ν = true :=
    h_fe_anc ν h_spent_a'
  rw [h_unspent_b] at h_spent_b
  exact Bool.noConfusion h_spent_b

/-- **cross-path pre-freeze `T_l1withdraw` ×
    post-freeze `T_recover_notes` pairwise input disjointness.**

    The structurally-deepest case. Pre-freeze burn-tx required
    nullifiers land in the frozen tree (G3's `Step.freeze`
    archive-extension premise + the archive-list ↔ Merkle-membership
    bridge + the `required_nullifier_frozen_at_anchor`).
    Post-freeze `T_recover_notes` inputs are non-frozen
    (`forced_exit_verifier_sound` clause iv). With the freeze
    snapshot pinned along `⊑` (via `StateAncestor`'s freeze
    monotonicity) and the two snaps' archive roots matching
    (via `frozen_nullifiers_archive_root_unique`), no input
    nullifier can appear in both events.

    Trace ordering: `step_a` (T_l1withdraw, pre-freeze) at `s_a`
    ⊑ `s_f` ⊑ `s_b` (T_recover_notes, post-freeze), with
    `freeze_step` happening at `s_f → s_f'` and producing
    `snap_freeze`. -/
theorem step_pair_l1withdraw_recover_notes_disjoint_inputs
    {s_a s_a' s_f s_f' s_b s_b' : GlobalState}
    {ctx_a : FinalCtx} {exit_a : ExitMsg} {epoch_a leafIdx_a : Nat}
    {snap_freeze : FrozenSnap}
    {fctx_b : ForcedExitCtx}
    (h_step_a : Step s_a (Transition.T_l1withdraw ctx_a exit_a epoch_a leafIdx_a) s_a')
    (h_freeze_step : Step s_f (Transition.T_freeze snap_freeze) s_f')
    (h_step_b : Step s_b (Transition.T_recover_notes fctx_b) s_b')
    -- Trace ordering: step_a's post-state ⊑ freeze step's pre-state ⊑ ...
    (h_anc_af : s_a' ⊑ s_f)
    (h_anc_fb : s_f' ⊑ s_b)
    (ν : Nullifier)
    (h_ν_a : ν ∈ (s_a.l2.tx_effects ctx_a.tx_hash).tee_required_nullifiers)
    (h_ν_b : ν ∈ fctx_b.nullifiers) :
    False := by
  -- Step 1: extract `EnclaveFinalValid s_a ctx_a` from step_a.
  have h_valid_a : EnclaveFinalValid s_a ctx_a := by
    cases h_step_a with
    | l1withdraw _ _ _ _ _ h_valid _ _ _ _ _ _ => exact h_valid
  -- Step 2: enclaved canonical tx_hash + archive containment from h_valid_a.
  have h_proven_a : s_a.l2.proven_archive ctx_a.archive_root = true := h_valid_a.1
  have h_archive_block_a :
      archive_contains_block ctx_a.exit_metadata_anchor ctx_a.archive_root :=
    h_valid_a.2.1
  obtain ⟨h_canon_meta, _h_canon_in⟩ :=
    enclave_final_canonical_tx_hash s_a ctx_a h_valid_a
  -- Step 3: ctx_a.exit_metadata_anchor ∈ s_a.l2.archive (via bridge axiom).
  have h_anchor_in_arch_a :
      ctx_a.exit_metadata_anchor ∈ s_a.l2.archive :=
    archive_contains_block_implies_list_membership s_a
      ctx_a.exit_metadata_anchor ctx_a.archive_root h_proven_a h_archive_block_a
  -- Step 4: lift to s_f.l2.archive via prefix monotonicity along ⊑.
  have h_anc_a_to_f : s_a ⊑ s_f :=
    StateAncestor.trans s_a s_a' s_f (Step.ancestry h_step_a) h_anc_af
  have h_anchor_in_arch_f :
      ctx_a.exit_metadata_anchor ∈ s_f.l2.archive := by
    have h_arch_prefix : s_a.l2.archive <+: s_f.l2.archive := h_anc_a_to_f.1
    obtain ⟨ts, h_arch_eq⟩ := h_arch_prefix
    rw [← h_arch_eq]
    exact List.mem_append_left ts h_anchor_in_arch_a
  -- Step 5: by G3's Step.freeze archive-extension premise.
  have h_freeze_archive_premise :
      ∀ β ∈ s_f.l2.archive, archive_contains_block β snap_freeze.archive_root := by
    cases h_freeze_step with
    | freeze _ _ h_archive => exact h_archive
  have h_archive_block_freeze :
      archive_contains_block ctx_a.exit_metadata_anchor snap_freeze.archive_root :=
    h_freeze_archive_premise ctx_a.exit_metadata_anchor h_anchor_in_arch_f
  -- Step 6: lift `s_a.l2.tx_effects ctx_a.tx_hash` to `s_f.l2`.
  have h_meta_some : (s_a.l2.tx_effects ctx_a.tx_hash).tee_metadata ≠ none := by
    rw [h_canon_meta]; exact Option.some_ne_none _
  have h_tx_eq_af : s_a.l2.tx_effects ctx_a.tx_hash =
                      s_f.l2.tx_effects ctx_a.tx_hash :=
    tx_effects_monotone_along_ancestor s_a s_f ctx_a.tx_hash h_anc_a_to_f h_meta_some
  -- Step 7: at s_f.l2, the same tee_metadata holds at ctx_a.tx_hash.
  have h_canon_meta_f :
      (s_f.l2.tx_effects ctx_a.tx_hash).tee_metadata =
        some (ctx_a.exit_metadata_signer.1, ctx_a.exit_metadata_signer.2,
              ctx_a.exit_metadata_anchor) := by
    rw [← h_tx_eq_af]; exact h_canon_meta
  -- Step 8: by the frozen-tree axiom, ν ∈ tee_required_nullifiers ⇒ frozen.
  have h_ν_in_req_f :
      ν ∈ (s_f.l2.tx_effects ctx_a.tx_hash).tee_required_nullifiers := by
    rw [← h_tx_eq_af]; exact h_ν_a
  have h_frozen_ν_freeze : frozen_nullifiers snap_freeze ν = true :=
    required_nullifier_frozen_at_anchor s_f.l2 snap_freeze
      ctx_a.exit_metadata_anchor ctx_a.exit_metadata_signer ctx_a.tx_hash
      h_archive_block_freeze h_canon_meta_f ν h_ν_in_req_f
  -- Step 9: extract `forced_exit_verifier_sound` clause (iv) for recover_notes side.
  obtain ⟨snap_b, _s_pre_freeze, _inputs, h_arch_b,
          _h_legit, _h_null_match, _h_amt, h_unfrozen⟩ :=
    Step.recover_notes_input_witness h_step_b
  have h_unfrozen_ν : frozen_nullifiers snap_b ν = false := h_unfrozen ν h_ν_b
  -- Step 10: connect snap_b.archive_root to snap_freeze.archive_root via the
  -- StateAncestor freeze monotonicity through s_f' ⊑ s_b.
  have h_freeze_at_f' : s_f'.portal.freeze = some snap_freeze := by
    cases h_freeze_step with
    | freeze _ _ _ => rfl
  have h_freeze_anc_fb : ∀ snap, s_f'.portal.freeze = some snap →
                                  s_b.portal.freeze = some snap := h_anc_fb.2.2.2.2.2.2.2.2.1
  have h_freeze_at_b : s_b.portal.freeze = some snap_freeze :=
    h_freeze_anc_fb snap_freeze h_freeze_at_f'
  -- Step.recover_notes premise: s_b.portal.freeze = some snap_b' AND
  -- fctx_b.archive_root = snap_b'.archive_root. Combined with h_freeze_at_b,
  -- snap_b' must equal snap_freeze.
  have h_arch_eq_b : fctx_b.archive_root = snap_freeze.archive_root := by
    cases h_step_b with
    | recover_notes _ snap_b' h_freeze_b' h_archive _ _ _ _ _ _ =>
      have h_snap_eq : snap_b' = snap_freeze := by
        rw [h_freeze_b'] at h_freeze_at_b
        exact Option.some.inj h_freeze_at_b
      rw [h_archive, h_snap_eq]
  -- snap_b.archive_root = fctx_b.archive_root = snap_freeze.archive_root.
  have h_snap_b_archive_eq : snap_b.archive_root = snap_freeze.archive_root := by
    rw [h_arch_b, h_arch_eq_b]
  -- Step 11: equate frozen_nullifiers snap_b and snap_freeze via axiom #2.
  have h_fn_eq : frozen_nullifiers snap_b = frozen_nullifiers snap_freeze :=
    frozen_nullifiers_archive_root_unique snap_b snap_freeze h_snap_b_archive_eq
  -- Step 12: contradiction.
  rw [h_fn_eq, h_frozen_ν_freeze] at h_unfrozen_ν
  exact Bool.noConfusion h_unfrozen_ν

------------------------------------------------------------------------------
-- ## trace-level pairwise input disjointness (composition)
--
-- Goal: lift the per-pair Step-level input-disjointness lemmas above
-- to a trace-level statement: for any well-formed trace τ and any two
-- distinct release positions in τ, the events have disjoint input
-- nullifier sets.
--
-- Two pieces of trace-level infrastructure are needed:
--
--   * `Trace.preStateAt τ i` — the state right before step i (i.e.,
--     `lastState` of the i-prefix). This is the pre-state for the
--     i-th step's `Step` derivation.
--   * `Trace.preStateAt`-monotonicity along position order: i ≤ j ⇒
--     `preStateAt i ⊑ preStateAt j`. Follows by repeated application
--     of `Step.ancestry` over the trace's snoc chain.
--
-- Plus `inputNullifiersOfStep` extracts the input-nullifier set per
-- transition kind.
--
-- The trace-level theorem then dispatches by transition kind on each
-- pair (i, j), invoking the appropriate per-pair lemma.
------------------------------------------------------------------------------

/-- The state right before step `i` in trace `τ`. Defined as the
    `lastState` of the `i`-prefix of `τ.steps`. For `i = 0`, this is
    `τ.initial`; for `i = τ.steps.length`, this is `τ.lastState`. -/
def Trace.preStateAt (τ : Trace) (i : Nat) : GlobalState :=
  Trace.lastState ⟨τ.initial, τ.steps.take i⟩

/-- The post-state of step `i` (= pre-state of step `i+1`). -/
def Trace.postStateAt (τ : Trace) (i : Nat) : GlobalState :=
  τ.preStateAt (i + 1)

/-- `preStateAt 0 = initial` (definitional). -/
theorem Trace.preStateAt_zero (τ : Trace) :
    τ.preStateAt 0 = τ.initial := by
  simp [Trace.preStateAt, Trace.lastState, List.take]

/-- `preStateAt n = lastState` for `n ≥ steps.length` (definitional
    via `List.take_length_le`). -/
theorem Trace.preStateAt_ge_length (τ : Trace) (n : Nat)
    (h : τ.steps.length ≤ n) :
    τ.preStateAt n = τ.lastState := by
  simp [Trace.preStateAt, Trace.lastState, List.take_of_length_le h]

/-- **Trace position monotonicity:** in a well-formed trace, the
    pre-state at position `i` is an ancestor of the pre-state at any
    later position `j`.

    Proof: induction on `WellFormedTrace`. For `nil`, both sides are
    `τ.initial`, so reflexive. For `snoc`, case-split on whether `j`
    is at-or-before the new last step or strictly after; the chain
    composes via `Step.ancestry` and `StateAncestor.trans`. -/
theorem WellFormedTrace.preStateAt_ancestry
    (τ : Trace) (hWF : WellFormedTrace τ) :
    ∀ (i j : Nat), i ≤ j → τ.preStateAt i ⊑ τ.preStateAt j := by
  induction hWF with
  | nil s =>
    intro i j _
    -- τ.steps = [], so preStateAt i = preStateAt j = s.
    show Trace.lastState ⟨s, ([] : List _).take i⟩ ⊑
         Trace.lastState ⟨s, ([] : List _).take j⟩
    simp [Trace.lastState, List.take]
    exact StateAncestor.refl s
  | snoc τ' t s_next _hWF_τ' hStep ih =>
    intro i j h_le
    -- τ.steps = τ'.steps ++ [(t, s_next)]; |τ.steps| = |τ'.steps| + 1.
    -- Three subcases: j ≤ |τ'.steps|, j ≥ |τ'.steps|+1 with i ≤ |τ'.steps|,
    -- and i ≥ |τ'.steps|+1.
    let τ : Trace := ⟨τ'.initial, τ'.steps ++ [(t, s_next)]⟩
    show τ.preStateAt i ⊑ τ.preStateAt j
    by_cases h_j_le : j ≤ τ'.steps.length
    case pos =>
      -- Both prefixes are within τ'.steps; reduce to IH on τ'.
      have h_take_j : (τ'.steps ++ [(t, s_next)]).take j = τ'.steps.take j := by
        rw [List.take_append_of_le_length h_j_le]
      have h_i_le : i ≤ τ'.steps.length := Nat.le_trans h_le h_j_le
      have h_take_i : (τ'.steps ++ [(t, s_next)]).take i = τ'.steps.take i := by
        rw [List.take_append_of_le_length h_i_le]
      show Trace.lastState ⟨τ'.initial, (τ'.steps ++ [(t, s_next)]).take i⟩ ⊑
           Trace.lastState ⟨τ'.initial, (τ'.steps ++ [(t, s_next)]).take j⟩
      rw [h_take_i, h_take_j]
      exact ih i j h_le
    case neg =>
      -- j > |τ'.steps|. preStateAt j = lastState of full trace = s_next.
      have h_j_gt : τ'.steps.length < j := by omega
      have h_take_j_full : (τ'.steps ++ [(t, s_next)]).take j =
                              τ'.steps ++ [(t, s_next)] := by
        apply List.take_of_length_le
        simp
        exact h_j_gt
      have h_pre_j_eq_snext :
          Trace.lastState ⟨τ'.initial, (τ'.steps ++ [(t, s_next)]).take j⟩ = s_next := by
        rw [h_take_j_full]
        exact Trace_lastState_snoc τ' t s_next
      show Trace.lastState ⟨τ'.initial, (τ'.steps ++ [(t, s_next)]).take i⟩ ⊑
           Trace.lastState ⟨τ'.initial, (τ'.steps ++ [(t, s_next)]).take j⟩
      rw [h_pre_j_eq_snext]
      by_cases h_i_le : i ≤ τ'.steps.length
      case pos =>
        -- preStateAt i is within τ'. By IH, preStateAt i ⊑ τ'.lastState.
        -- Then τ'.lastState ⊑ s_next via Step.ancestry.
        have h_take_i : (τ'.steps ++ [(t, s_next)]).take i = τ'.steps.take i := by
          rw [List.take_append_of_le_length h_i_le]
        rw [h_take_i]
        -- IH at (i, τ'.steps.length) gives the ⊑ between the two preStateAt forms.
        have h_ih_full : τ'.preStateAt i ⊑ τ'.preStateAt τ'.steps.length :=
          ih i τ'.steps.length h_i_le
        have h_pre_τ'_at_len :
            τ'.preStateAt τ'.steps.length = τ'.lastState :=
          Trace.preStateAt_ge_length τ' τ'.steps.length (Nat.le_refl _)
        rw [h_pre_τ'_at_len] at h_ih_full
        have h_τ'_to_snext : τ'.lastState ⊑ s_next := Step.ancestry hStep
        -- The goal still uses the unfolded preStateAt for `i`. Use that.
        show Trace.lastState ⟨τ'.initial, τ'.steps.take i⟩ ⊑ s_next
        exact StateAncestor.trans _ τ'.lastState s_next h_ih_full h_τ'_to_snext
      case neg =>
        have h_i_gt : τ'.steps.length < i := by omega
        have h_take_i_full : (τ'.steps ++ [(t, s_next)]).take i =
                                τ'.steps ++ [(t, s_next)] := by
          apply List.take_of_length_le
          simp
          exact h_i_gt
        have h_pre_i_eq_snext :
            Trace.lastState ⟨τ'.initial, (τ'.steps ++ [(t, s_next)]).take i⟩ = s_next := by
          rw [h_take_i_full]
          exact Trace_lastState_snoc τ' t s_next
        rw [h_pre_i_eq_snext]
        exact StateAncestor.refl s_next

/-- Per-transition input-nullifier set extractor. For release events,
    returns the input nullifier list at the given pre-state; for
    non-release transitions, returns the empty list.

    For `T_l1withdraw` / `T_recover_msg`: the burn tx's
    `tee_required_nullifiers` (which contains the operation's input
    notes' nullifiers + deposit nullifiers; for the disjointness
    argument we treat them uniformly).
    For `T_recover_notes`: `fctx.nullifiers` directly. -/
def inputNullifiersOfStep (s : GlobalState) (t : Transition) : List Nullifier :=
  match t with
  | Transition.T_l1withdraw ctx _ _ _ =>
      (s.l2.tx_effects ctx.tx_hash).tee_required_nullifiers
  | Transition.T_recover_msg ctx _ _ _ =>
      (s.l2.tx_effects ctx.tx_hash).tee_required_nullifiers
  | Transition.T_recover_notes fctx => fctx.nullifiers
  | _ => []

/-- **Step witness extractor at trace position.**

    For any well-formed trace `τ` and any in-range index `i`, recover
    the per-position `Step` witness: `Step (preStateAt i)
    (steps[i].fst) (preStateAt (i+1))`.

    Proof: induction on `WellFormedTrace`. In the snoc case, two
    sub-cases on whether `i` lies within the prefix or hits the new
    last step. -/
theorem WellFormedTrace.step_at
    (τ : Trace) (hWF : WellFormedTrace τ)
    (i : Nat) (h_lt : i < τ.steps.length) :
    Step (τ.preStateAt i) (τ.steps.get ⟨i, h_lt⟩).fst
         (τ.preStateAt (i + 1)) := by
  induction hWF with
  | nil s => exact absurd h_lt (by simp)
  | snoc τ' t s_next _hWF_τ' hStep ih =>
    -- τ.steps = τ'.steps ++ [(t, s_next)].
    by_cases h_in_τ' : i < τ'.steps.length
    case pos =>
      -- i is in the prefix τ'.steps. The step at i is the same as in τ'.
      have h_step_τ' :
          Step (τ'.preStateAt i) (τ'.steps.get ⟨i, h_in_τ'⟩).fst
               (τ'.preStateAt (i + 1)) :=
        ih h_in_τ'
      have h_take_i :
          (τ'.steps ++ [(t, s_next)]).take i = τ'.steps.take i :=
        List.take_append_of_le_length (Nat.le_of_lt h_in_τ')
      have h_take_succ :
          (τ'.steps ++ [(t, s_next)]).take (i + 1) = τ'.steps.take (i + 1) :=
        List.take_append_of_le_length h_in_τ'
      have h_pre_eq_i :
          Trace.lastState ⟨τ'.initial, (τ'.steps ++ [(t, s_next)]).take i⟩ =
          τ'.preStateAt i := by
        unfold Trace.preStateAt; rw [h_take_i]
      have h_pre_eq_succ :
          Trace.lastState ⟨τ'.initial, (τ'.steps ++ [(t, s_next)]).take (i + 1)⟩ =
          τ'.preStateAt (i + 1) := by
        unfold Trace.preStateAt; rw [h_take_succ]
      have h_steps_get :
          ((τ'.steps ++ [(t, s_next)]).get ⟨i, h_lt⟩).fst =
          (τ'.steps.get ⟨i, h_in_τ'⟩).fst := by
        congr 1
        rw [List.get_eq_getElem, List.get_eq_getElem]
        exact List.getElem_append_left τ'.steps [(t, s_next)] h_in_τ'
      show Step (Trace.lastState ⟨τ'.initial, (τ'.steps ++ [(t, s_next)]).take i⟩)
                ((τ'.steps ++ [(t, s_next)]).get ⟨i, h_lt⟩).fst
                (Trace.lastState ⟨τ'.initial, (τ'.steps ++ [(t, s_next)]).take (i + 1)⟩)
      rw [h_pre_eq_i, h_pre_eq_succ, h_steps_get]
      exact h_step_τ'
    case neg =>
      -- i = τ'.steps.length (the only remaining case).
      have h_len_eq :
          ({ initial := τ'.initial,
             steps := τ'.steps ++ [(t, s_next)] } : Trace).steps.length =
            τ'.steps.length + 1 := by simp
      have h_i_eq : i = τ'.steps.length := by
        rw [h_len_eq] at h_lt
        omega
      subst h_i_eq
      -- The step at position τ'.steps.length is hStep.
      have h_pre_at_len :
          Trace.lastState ⟨τ'.initial, (τ'.steps ++ [(t, s_next)]).take τ'.steps.length⟩ =
          τ'.lastState := by
        have : (τ'.steps ++ [(t, s_next)]).take τ'.steps.length = τ'.steps := by
          rw [List.take_append_of_le_length (Nat.le_refl _)]
          exact List.take_length τ'.steps
        rw [this]
      have h_pre_at_succ :
          Trace.lastState ⟨τ'.initial,
                           (τ'.steps ++ [(t, s_next)]).take (τ'.steps.length + 1)⟩ =
          s_next := by
        have : (τ'.steps ++ [(t, s_next)]).take (τ'.steps.length + 1) =
                 τ'.steps ++ [(t, s_next)] := by
          apply List.take_of_length_le
          simp
        rw [this]
        exact Trace_lastState_snoc τ' t s_next
      have h_step_get :
          ((τ'.steps ++ [(t, s_next)]).get ⟨τ'.steps.length, h_lt⟩).fst = t := by
        -- The element at index = length-of-first-list in (l ++ [x]) is x.
        have h_get : ∀ (l : List (Transition × GlobalState))
                       (h : l.length < (l ++ [(t, s_next)]).length),
                       (l ++ [(t, s_next)]).get ⟨l.length, h⟩ = (t, s_next) := by
          intro l h
          induction l with
          | nil => rfl
          | cons _ rest ih =>
            have h' : rest.length < (rest ++ [(t, s_next)]).length := by simp
            exact ih h'
        rw [h_get τ'.steps h_lt]
      show Step (Trace.lastState
                   ⟨τ'.initial, (τ'.steps ++ [(t, s_next)]).take τ'.steps.length⟩)
                ((τ'.steps ++ [(t, s_next)]).get ⟨τ'.steps.length, h_lt⟩).fst
                (Trace.lastState
                   ⟨τ'.initial,
                    (τ'.steps ++ [(t, s_next)]).take (τ'.steps.length + 1)⟩)
      rw [h_pre_at_len, h_pre_at_succ, h_step_get]
      exact hStep

/-- **`Step.preserves_freeze_unless_freeze`** — Lean's six non-`T_freeze`
    `apply*` functions do not change the freeze field; the `T_freeze`
    constructor itself sets it from `none`. Hence the only `Step` that
    can transition `freeze = none` to `freeze = some snap` is a
    `T_freeze snap` step.

    Used by `WellFormedTrace.freeze_origin` to identify the freeze
    step witness in a trace.

    *Proof:* case analysis on `Step`. For each non-`T_freeze` case,
    derive contradiction from `applyXxx`'s freeze-preservation. For
    `T_freeze`, the constructor's argument IS the snap, and the
    transition equality follows. -/
theorem Step.transition_eq_freeze_of_freeze_change
    {s s' : GlobalState} {t : Transition} (h : Step s t s')
    (h_pre_none : s.portal.freeze = none)
    (snap : FrozenSnap)
    (h_post_some : s'.portal.freeze = some snap) :
    t = Transition.T_freeze snap := by
  cases h with
  | deposit m _ _ =>
    -- s' = applyDeposit s m; freeze unchanged. Contradiction.
    show _ = _
    have : (applyDeposit s m).portal.freeze = s.portal.freeze := rfl
    rw [this, h_pre_none] at h_post_some
    exact absurd h_post_some (by simp)
  | l2_block _ _ _ =>
    -- s' = { portal := s.portal, l2 := l2_after }; portal.freeze = s.portal.freeze.
    show _ = _
    rw [h_pre_none] at h_post_some
    exact absurd h_post_some (by simp)
  | l1withdraw ctx exit epoch leafIdx _ _ _ _ _ _ _ _ =>
    -- applyL1Withdraw doesn't touch freeze.
    show _ = _
    have h_eq : (applyL1Withdraw s ctx exit epoch leafIdx).portal.freeze =
                  s.portal.freeze := rfl
    rw [h_eq, h_pre_none] at h_post_some
    exact absurd h_post_some (by simp)
  | recover_msg ctx exit epoch leafIdx snap_pre h_freeze _ _ _ _ _ _ _ =>
    -- recover_msg requires s.freeze = some snap_pre. Contradicts h_pre_none.
    rw [h_freeze] at h_pre_none
    exact absurd h_pre_none (by simp)
  | recover_notes fctx snap_pre h_freeze _ _ _ _ _ _ _ =>
    rw [h_freeze] at h_pre_none
    exact absurd h_pre_none (by simp)
  | freeze snap_step _ _ =>
    -- s' = applyFreeze s snap_step; (applyFreeze s snap_step).freeze = some snap_step.
    have h_eq : (applyFreeze s snap_step).portal.freeze = some snap_step := rfl
    rw [h_eq] at h_post_some
    have h_snap_eq : snap_step = snap := Option.some.inj h_post_some
    rw [h_snap_eq]
  | register_pk addr pk m _ =>
    show _ = _
    have h_eq : (applyRegisterPk s addr pk m).portal.freeze =
                  s.portal.freeze := rfl
    rw [h_eq, h_pre_none] at h_post_some
    exact absurd h_post_some (by simp)

/-- **`WellFormedTrace.freeze_origin`** — locate the position where
    the freeze transition occurred in a well-formed trace.

    Given a trace whose initial state was unfrozen and whose state at
    position `j` is post-freeze with snap `snap`, find some `k < j`
    such that the step at `k` is `T_freeze snap`.

    *Proof:* induction on `j`. Base case `j = 0` contradicts
    `h_init_none = h_freeze_at_j`. Inductive case: dispatch on
    whether `preStateAt j'` is frozen or not. -/
theorem WellFormedTrace.freeze_origin
    (τ : Trace) (hWF : WellFormedTrace τ)
    (h_init_none : τ.initial.portal.freeze = none) :
    ∀ (j : Nat), j ≤ τ.steps.length →
      ∀ (snap : FrozenSnap),
        (τ.preStateAt j).portal.freeze = some snap →
        ∃ (k : Nat), ∃ (h_k : k < τ.steps.length), k < j ∧
            (τ.steps.get ⟨k, h_k⟩).fst = Transition.T_freeze snap := by
  intro j
  induction j with
  | zero =>
    intro _ snap h_freeze_j
    rw [Trace.preStateAt_zero] at h_freeze_j
    rw [h_init_none] at h_freeze_j
    exact absurd h_freeze_j (by simp)
  | succ j' ih =>
    intro h_j_le snap h_freeze_j
    -- preStateAt (j' + 1) is post-freeze. Two cases on preStateAt j':
    by_cases h_pre_j' : (τ.preStateAt j').portal.freeze = none
    case pos =>
      -- Step at j' transitioned freeze from none to some snap. Hence is T_freeze snap.
      have h_j'_lt : j' < τ.steps.length := by omega
      have h_step_j' := WellFormedTrace.step_at τ hWF j' h_j'_lt
      have h_t_eq : (τ.steps.get ⟨j', h_j'_lt⟩).fst = Transition.T_freeze snap :=
        Step.transition_eq_freeze_of_freeze_change h_step_j' h_pre_j' snap h_freeze_j
      exact ⟨j', h_j'_lt, by omega, h_t_eq⟩
    case neg =>
      -- preStateAt j' is already post-freeze. Apply IH to find an earlier transition.
      have h_freeze_j'_some : ∃ snap', (τ.preStateAt j').portal.freeze = some snap' := by
        match h : (τ.preStateAt j').portal.freeze with
        | some snap' => exact ⟨snap', rfl⟩
        | none => exact absurd h h_pre_j'
      obtain ⟨snap', h_freeze_j'⟩ := h_freeze_j'_some
      -- snap' = snap by freeze monotonicity (preStateAt j' ⊑ preStateAt (j'+1)).
      have h_anc : τ.preStateAt j' ⊑ τ.preStateAt (j' + 1) :=
        WellFormedTrace.preStateAt_ancestry τ hWF j' (j' + 1) (by omega)
      have h_freeze_anc := h_anc.2.2.2.2.2.2.2.2.1
      have h_at_succ := h_freeze_anc snap' h_freeze_j'
      rw [h_freeze_j] at h_at_succ
      have h_snap_eq : snap' = snap := (Option.some.inj h_at_succ).symm
      rw [h_snap_eq] at h_freeze_j'
      -- IH: find earlier k' < j' with T_freeze snap.
      have h_j'_le : j' ≤ τ.steps.length := by omega
      obtain ⟨k', h_k'_lt, h_k'_lt_j', h_t_k'⟩ := ih h_j'_le snap h_freeze_j'
      exact ⟨k', h_k'_lt, by omega, h_t_k'⟩

------------------------------------------------------------------------------

/-- **trace-level pairwise input-disjointness for
    same-path / cross-path-consumed-outbox / same-path-recover_notes
    cases.**

    Given a well-formed trace τ and two distinct positions i, j where
    both events are release events of types in the "consumed_outbox or
    forced_exit_nullifiers" group (i.e., both are
    `T_l1withdraw`/`T_recover_msg`, OR both are `T_recover_notes`),
    no input nullifier is shared.

    The statement is restricted to "same family" pairs to avoid the
    cross-path pre-freeze × post-freeze case, which requires
    additional infrastructure (finding the intermediate `T_freeze`
    step). That case is handled by the standalone
    `step_pair_l1withdraw_recover_notes_disjoint_inputs` lemma when
    the user provides the freeze step witness.

    For each in-family pair, this theorem dispatches to the
    corresponding per-pair lemma (`step_pair_*_disjoint_inputs`)
    after extracting the Step witnesses via `step_at` and the
    ancestry relation via `preStateAt_ancestry`. -/
theorem trace_releases_pairwise_disjoint_inputs_in_family
    (τ : Trace) (hWF : WellFormedTrace τ)
    (i j : Nat) (h_i : i < τ.steps.length) (h_j : j < τ.steps.length)
    (h_lt : i < j)
    (ν : Nullifier)
    -- Both events are l1withdraw/recover_msg, OR both are recover_notes
    (h_in_family :
        (∃ ctx_i exit_i ep_i lf_i,
            (τ.steps.get ⟨i, h_i⟩).fst = Transition.T_l1withdraw ctx_i exit_i ep_i lf_i ∨
            (τ.steps.get ⟨i, h_i⟩).fst = Transition.T_recover_msg ctx_i exit_i ep_i lf_i) ∧
        (∃ ctx_j exit_j ep_j lf_j,
            (τ.steps.get ⟨j, h_j⟩).fst = Transition.T_l1withdraw ctx_j exit_j ep_j lf_j ∨
            (τ.steps.get ⟨j, h_j⟩).fst = Transition.T_recover_msg ctx_j exit_j ep_j lf_j)
        ∨
        (∃ fctx_i, (τ.steps.get ⟨i, h_i⟩).fst = Transition.T_recover_notes fctx_i) ∧
        (∃ fctx_j, (τ.steps.get ⟨j, h_j⟩).fst = Transition.T_recover_notes fctx_j))
    (h_in_i : ν ∈ inputNullifiersOfStep (τ.preStateAt i) (τ.steps.get ⟨i, h_i⟩).fst)
    (h_in_j : ν ∈ inputNullifiersOfStep (τ.preStateAt j) (τ.steps.get ⟨j, h_j⟩).fst) :
    False := by
  -- Step witnesses at positions i and j.
  have h_step_i := WellFormedTrace.step_at τ hWF i h_i
  have h_step_j := WellFormedTrace.step_at τ hWF j h_j
  -- Ancestry: preStateAt (i+1) ⊑ preStateAt j (since i + 1 ≤ j).
  have h_anc_succ : τ.preStateAt (i + 1) ⊑ τ.preStateAt j :=
    WellFormedTrace.preStateAt_ancestry τ hWF (i + 1) j h_lt
  -- Dispatch on the in-family hypothesis.
  rcases h_in_family with ⟨h_outbox_i, h_outbox_j⟩ | ⟨h_notes_i, h_notes_j⟩
  case inl =>
    -- Both events are l1withdraw or recover_msg.
    obtain ⟨ctx_i, exit_i, ep_i, lf_i, h_t_i⟩ := h_outbox_i
    obtain ⟨ctx_j, exit_j, ep_j, lf_j, h_t_j⟩ := h_outbox_j
    -- Rewrite the goal/hypotheses' transition shapes.
    -- 4 sub-cases: (l1, l1), (l1, msg), (msg, l1), (msg, msg).
    rcases h_t_i with h_t_i | h_t_i
    all_goals rcases h_t_j with h_t_j | h_t_j
    all_goals (
      rw [h_t_i] at h_step_i h_in_i
      rw [h_t_j] at h_step_j h_in_j
      simp [inputNullifiersOfStep] at h_in_i h_in_j)
    -- Case (l1, l1):
    case _ =>
      exact step_pair_l1withdraw_disjoint_inputs h_step_i h_step_j h_anc_succ ν
              h_in_i h_in_j
    -- Case (l1, msg):
    case _ =>
      exact step_pair_l1withdraw_recover_msg_disjoint_inputs
              h_step_i h_step_j h_anc_succ ν h_in_i h_in_j
    -- Case (msg, l1) at i < j: IMPOSSIBLE. After T_recover_msg at
    -- position i, the post-state is post-freeze (s.portal.freeze =
    -- some snap, preserved by applyRecoverMsg). By freeze
    -- monotonicity in `StateAncestor`, preStateAt j is also
    -- post-freeze. But T_l1withdraw's premise requires
    -- preStateAt j.portal.freeze = none. Contradiction.
    case _ =>
      exfalso
      -- Extract the freeze snap from the recover_msg event at i.
      have h_freeze_i_some :
          ∃ snap, (τ.preStateAt i).portal.freeze = some snap := by
        generalize h_post_eq_i : τ.preStateAt (i + 1) = s_post_i at h_step_i
        cases h_step_i with
        | recover_msg _ _ _ _ snap h_freeze _ _ _ _ _ _ _ _ =>
          exact ⟨snap, h_freeze⟩
      obtain ⟨snap, h_freeze_i⟩ := h_freeze_i_some
      -- Lift to preStateAt (i+1) via Step.ancestry's freeze conjunct.
      have h_anc_i_to_succ : τ.preStateAt i ⊑ τ.preStateAt (i + 1) :=
        Step.ancestry h_step_i
      have h_freeze_succ : (τ.preStateAt (i + 1)).portal.freeze = some snap :=
        h_anc_i_to_succ.2.2.2.2.2.2.2.2.1 snap h_freeze_i
      -- Lift to preStateAt j via preStateAt_ancestry.
      have h_freeze_anc_succ_to_j := h_anc_succ.2.2.2.2.2.2.2.2.1
      have h_freeze_j : (τ.preStateAt j).portal.freeze = some snap :=
        h_freeze_anc_succ_to_j snap h_freeze_succ
      -- Extract the freeze=none premise from h_step_j (generalizing the
      -- post-state to make `cases` succeed).
      have h_freeze_j_none : (τ.preStateAt j).portal.freeze = none := by
        generalize h_post_eq : τ.preStateAt (j + 1) = s_post at h_step_j
        cases h_step_j with
        | l1withdraw _ _ _ _ h_freeze _ _ _ _ _ _ _ => exact h_freeze
      rw [h_freeze_j] at h_freeze_j_none
      exact Option.noConfusion h_freeze_j_none
    -- Case (msg, msg):
    case _ =>
      exact step_pair_recover_msg_disjoint_inputs h_step_i h_step_j h_anc_succ ν
              h_in_i h_in_j
  case inr =>
    -- Both events are recover_notes.
    obtain ⟨fctx_i, h_t_i⟩ := h_notes_i
    obtain ⟨fctx_j, h_t_j⟩ := h_notes_j
    rw [h_t_i] at h_step_i h_in_i
    rw [h_t_j] at h_step_j h_in_j
    simp [inputNullifiersOfStep] at h_in_i h_in_j
    exact step_pair_recover_notes_disjoint_inputs h_step_i h_step_j h_anc_succ ν
            h_in_i h_in_j

/-- **trace-level pairwise input-disjointness for
    cross-path `T_l1withdraw` × `T_recover_notes`.**

    Given a well-formed trace τ starting from an unfrozen state, with
    `T_l1withdraw` at position i and `T_recover_notes` at position j
    (i < j), no input nullifier is shared.

    The freeze-step witness in between is located via
    `WellFormedTrace.freeze_origin` (since `T_recover_notes`'s
    pre-state is post-freeze and `T_l1withdraw`'s pre-state is
    pre-freeze, the freeze transition happens at some k with
    i+1 ≤ k < j). Then `step_pair_l1withdraw_recover_notes_disjoint_inputs`
    discharges the per-pair argument. -/
theorem trace_releases_pairwise_disjoint_inputs_l1_notes
    (τ : Trace) (hWF : WellFormedTrace τ)
    (h_init_none : τ.initial.portal.freeze = none)
    (i j : Nat) (h_i : i < τ.steps.length) (h_j : j < τ.steps.length)
    (_h_lt : i < j)
    (ctx_i : FinalCtx) (exit_i : ExitMsg) (ep_i lf_i : Nat)
    (h_t_i : (τ.steps.get ⟨i, h_i⟩).fst =
               Transition.T_l1withdraw ctx_i exit_i ep_i lf_i)
    (fctx_j : ForcedExitCtx)
    (h_t_j : (τ.steps.get ⟨j, h_j⟩).fst = Transition.T_recover_notes fctx_j)
    (ν : Nullifier)
    (h_in_i : ν ∈ inputNullifiersOfStep (τ.preStateAt i) (τ.steps.get ⟨i, h_i⟩).fst)
    (h_in_j : ν ∈ inputNullifiersOfStep (τ.preStateAt j) (τ.steps.get ⟨j, h_j⟩).fst) :
    False := by
  -- Step witnesses at i and j (with the transition rewrites).
  have h_step_i := WellFormedTrace.step_at τ hWF i h_i
  have h_step_j := WellFormedTrace.step_at τ hWF j h_j
  rw [h_t_i] at h_step_i h_in_i
  rw [h_t_j] at h_step_j h_in_j
  simp [inputNullifiersOfStep] at h_in_i h_in_j
  -- Extract the freeze snap from T_recover_notes at j: preStateAt j.freeze = some snap.
  have h_freeze_at_j : ∃ snap, (τ.preStateAt j).portal.freeze = some snap := by
    generalize h_post_eq : τ.preStateAt (j + 1) = s_post at h_step_j
    cases h_step_j with
    | recover_notes _ snap h_freeze _ _ _ _ _ _ _ => exact ⟨snap, h_freeze⟩
  obtain ⟨snap_freeze, h_freeze_j⟩ := h_freeze_at_j
  -- Apply freeze_origin: find k with i ≤ k < j (we'll show i+1 ≤ k below)
  -- such that the step at k is T_freeze snap_freeze.
  have h_j_le : j ≤ τ.steps.length := Nat.le_of_lt h_j
  obtain ⟨k, h_k_lt, h_k_lt_j, h_t_k⟩ :=
    WellFormedTrace.freeze_origin τ hWF h_init_none j h_j_le snap_freeze h_freeze_j
  -- Get the freeze step witness.
  have h_step_k := WellFormedTrace.step_at τ hWF k h_k_lt
  rw [h_t_k] at h_step_k
  -- Argue i + 1 ≤ k. The l1withdraw step requires preStateAt i.freeze = none;
  -- by Step.ancestry, preStateAt (i+1).freeze = none too. The freeze transition
  -- at k (preStateAt k.freeze = none → preStateAt (k+1).freeze = some) cannot
  -- be earlier than i+1, since preStateAt i+1 is unfrozen.
  have h_freeze_at_i_succ : (τ.preStateAt (i + 1)).portal.freeze = none := by
    -- preStateAt i.freeze = none from l1withdraw. Step.ancestry preserves this.
    -- For non-freeze Steps freeze is preserved; for our specific T_l1withdraw,
    -- applyL1Withdraw preserves freeze.
    have h_freeze_pre : (τ.preStateAt i).portal.freeze = none := by
      generalize h_post_eq : τ.preStateAt (i + 1) = s_post at h_step_i
      cases h_step_i with
      | l1withdraw _ _ _ _ h_freeze _ _ _ _ _ _ _ => exact h_freeze
    -- preStateAt (i+1) = applyL1Withdraw (preStateAt i) ctx_i exit_i ep_i lf_i.
    -- The post-state's freeze field equals the pre-state's freeze field.
    -- We use a structural argument: the Step's post-state matches applyL1Withdraw,
    -- which preserves freeze. Since Step's index pinning gives s_a' = preStateAt (i+1),
    -- preStateAt (i+1).freeze = preStateAt i.freeze.
    -- Cleaner: extract via Step.ancestry's freeze-monotonicity in reverse?
    -- Actually `applyL1Withdraw` doesn't change freeze, so we can show this directly.
    -- applyL1Withdraw structurally preserves freeze. Use cases extraction.
    generalize h_post_eq : τ.preStateAt (i + 1) = s_post at h_step_i
    cases h_step_i with
    | l1withdraw _ _ _ _ _ _ _ _ _ _ _ _ =>
      -- After cases, h_post_eq : τ.preStateAt (i+1) = applyL1Withdraw ...
      simp [h_post_eq, applyL1Withdraw, h_freeze_pre]
  -- Now we have preStateAt (i+1).freeze = none and preStateAt k.freeze = none
  -- (the latter from freeze_origin's structure — actually, freeze_origin returned
  -- the position k where step k is T_freeze, and at preStateAt k the freeze is none).
  -- Wait, we don't directly have preStateAt k.freeze = none from freeze_origin's
  -- output, just that step k = T_freeze. But Step.freeze's premise IS that
  -- preStateAt k.freeze = none, which we can extract.
  have _h_freeze_at_k_pre : (τ.preStateAt k).portal.freeze = none := by
    generalize h_post_eq : τ.preStateAt (k + 1) = s_post at h_step_k
    cases h_step_k with
    | freeze _ h_none _ => exact h_none
  -- Now we need i + 1 ≤ k. Suppose k < i + 1, i.e., k ≤ i. Then preStateAt k ⊑
  -- preStateAt (i+1). By freeze monotonicity, preStateAt k.freeze = none and
  -- preStateAt (i+1).freeze = none — both consistent. But ALSO preStateAt (k+1)
  -- has freeze = some snap_freeze (from freeze_origin's argument that step k
  -- transitions to some snap). This means preStateAt (k+1).freeze = some snap_freeze.
  -- And preStateAt (k+1) ⊑ preStateAt (i+1) (when k+1 ≤ i+1, i.e., k ≤ i). So
  -- preStateAt (i+1).freeze = some snap_freeze. But we have preStateAt (i+1).freeze
  -- = none. Contradiction.
  -- Hence k > i, i.e., i + 1 ≤ k.
  have h_succ_k_freeze : (τ.preStateAt (k + 1)).portal.freeze = some snap_freeze := by
    -- Step k is T_freeze snap_freeze; applyFreeze sets freeze to some snap_freeze.
    generalize h_post_eq : τ.preStateAt (k + 1) = s_post at h_step_k
    cases h_step_k with
    | freeze _ _ _ =>
      simp [h_post_eq, applyFreeze]
  have h_i_lt_k : i < k := by
    -- Suppose k ≤ i. Then k + 1 ≤ i + 1, so preStateAt (k+1) ⊑ preStateAt (i+1).
    -- preStateAt (k+1).freeze = some snap_freeze, lifted to preStateAt (i+1).
    -- But preStateAt (i+1).freeze = none. Contradiction.
    by_cases h_lt_or : i < k
    · exact h_lt_or
    · exfalso
      have h_le : k + 1 ≤ i + 1 := by omega
      have h_anc : τ.preStateAt (k + 1) ⊑ τ.preStateAt (i + 1) :=
        WellFormedTrace.preStateAt_ancestry τ hWF (k + 1) (i + 1) h_le
      have h_freeze_anc := h_anc.2.2.2.2.2.2.2.2.1
      have h_freeze_succ_lift :
          (τ.preStateAt (i + 1)).portal.freeze = some snap_freeze :=
        h_freeze_anc snap_freeze h_succ_k_freeze
      rw [h_freeze_at_i_succ] at h_freeze_succ_lift
      exact Option.noConfusion h_freeze_succ_lift
  -- Apply step_pair_l1withdraw_recover_notes_disjoint_inputs.
  have h_anc_af : τ.preStateAt (i + 1) ⊑ τ.preStateAt k :=
    WellFormedTrace.preStateAt_ancestry τ hWF (i + 1) k (by omega)
  have h_anc_fb : τ.preStateAt (k + 1) ⊑ τ.preStateAt j :=
    WellFormedTrace.preStateAt_ancestry τ hWF (k + 1) j (by omega)
  exact step_pair_l1withdraw_recover_notes_disjoint_inputs
          h_step_i h_step_k h_step_j h_anc_af h_anc_fb ν h_in_i h_in_j

/-- **trace-level pairwise input-disjointness for
    cross-path `T_recover_msg` × `T_recover_notes`.**

    Both events are post-freeze and reference the same freeze snap
    (one-shot freeze, freeze monotone in `StateAncestor`); hence
    `ctx.archive_root = fctx.archive_root`. Apply
    `recover_msg_recover_notes_inputs_disjoint` after extracting the
    canonical `(tx_hash, tee_metadata)` pair via
    `enclave_final_canonical_tx_hash`. -/
theorem trace_releases_pairwise_disjoint_inputs_msg_notes
    (τ : Trace) (hWF : WellFormedTrace τ)
    (i j : Nat) (h_i : i < τ.steps.length) (h_j : j < τ.steps.length)
    (h_lt : i < j)
    (ctx_i : FinalCtx) (exit_i : ExitMsg) (ep_i lf_i : Nat)
    (h_t_i : (τ.steps.get ⟨i, h_i⟩).fst =
               Transition.T_recover_msg ctx_i exit_i ep_i lf_i)
    (fctx_j : ForcedExitCtx)
    (h_t_j : (τ.steps.get ⟨j, h_j⟩).fst = Transition.T_recover_notes fctx_j)
    (ν : Nullifier)
    (h_in_i : ν ∈ inputNullifiersOfStep (τ.preStateAt i) (τ.steps.get ⟨i, h_i⟩).fst)
    (h_in_j : ν ∈ inputNullifiersOfStep (τ.preStateAt j) (τ.steps.get ⟨j, h_j⟩).fst) :
    False := by
  have h_step_i := WellFormedTrace.step_at τ hWF i h_i
  have h_step_j := WellFormedTrace.step_at τ hWF j h_j
  rw [h_t_i] at h_step_i h_in_i
  rw [h_t_j] at h_step_j h_in_j
  simp [inputNullifiersOfStep] at h_in_i h_in_j
  -- Extract snap_i + ctx_i.archive_root = snap_i.archive_root from recover_msg.
  have h_snap_i :
      ∃ snap_i, (τ.preStateAt i).portal.freeze = some snap_i ∧
                ctx_i.archive_root = snap_i.archive_root := by
    generalize h_post_eq : τ.preStateAt (i + 1) = s_post at h_step_i
    cases h_step_i with
    | recover_msg _ _ _ _ snap_i h_freeze _ h_archive _ _ _ _ _ _ =>
      exact ⟨snap_i, h_freeze, h_archive⟩
  obtain ⟨snap_i, h_freeze_i, h_archive_i⟩ := h_snap_i
  -- Lift to preStateAt j via freeze monotonicity (i < j).
  have h_anc_ij : τ.preStateAt i ⊑ τ.preStateAt j :=
    WellFormedTrace.preStateAt_ancestry τ hWF i j (Nat.le_of_lt h_lt)
  have h_freeze_anc := h_anc_ij.2.2.2.2.2.2.2.2.1
  have h_freeze_at_j : (τ.preStateAt j).portal.freeze = some snap_i :=
    h_freeze_anc snap_i h_freeze_i
  -- Extract fctx_j.archive_root = snap_j'.archive_root with snap_j' = snap_i.
  have h_archive_j : fctx_j.archive_root = snap_i.archive_root := by
    generalize h_post_eq : τ.preStateAt (j + 1) = s_post at h_step_j
    cases h_step_j with
    | recover_notes _ snap_j' h_freeze_j' h_archive_j' _ _ _ _ _ _ =>
      have h_snap_eq : snap_j' = snap_i := by
        rw [h_freeze_j'] at h_freeze_at_j
        exact Option.some.inj h_freeze_at_j
      rw [h_archive_j', h_snap_eq]
  -- Now ctx_i.archive_root = fctx_j.archive_root.
  have h_same_archive_root : ctx_i.archive_root = fctx_j.archive_root := by
    rw [h_archive_i, h_archive_j]
  -- Get (txh, meta) via `enclave_final_canonical_tx_hash` on h_step_i's EnclaveFinalValid.
  have h_valid_i : EnclaveFinalValid (τ.preStateAt i) ctx_i := by
    generalize h_post_eq : τ.preStateAt (i + 1) = s_post at h_step_i
    cases h_step_i with
    | recover_msg _ _ _ _ _ _ _ _ h_valid _ _ _ _ _ => exact h_valid
  obtain ⟨h_meta_msg, _⟩ := enclave_final_canonical_tx_hash _ ctx_i h_valid_i
  -- Apply the per-pair lemma.
  exact recover_msg_recover_notes_inputs_disjoint
          _ _ ctx_i exit_i ep_i lf_i h_step_i
          _ _ fctx_j h_step_j
          h_same_archive_root
          ctx_i.tx_hash ν h_in_i h_meta_msg h_in_j

/-- **headline pairwise input-disjointness theorem.**

    For any well-formed trace τ starting from an unfrozen state, no
    two distinct positions in τ.steps share an input nullifier. This
    is the trace-level pairwise-disjointness obligation the §8
    injection theorem requires.

    *Proof:* dispatch on whether `i < j` or `j < i` (since `i ≠ j`),
    then case-analyze the transitions at i and j. Non-release
    transitions have empty `inputNullifiersOfStep`, so the membership
    hypotheses contradict. Release pairs invoke the appropriate
    sub-theorem (`_in_family`, `_l1_notes`, or `_msg_notes`). -/
theorem releases_pairwise_disjoint_inputs
    (τ : Trace) (hWF : WellFormedTrace τ)
    (h_init_none : τ.initial.portal.freeze = none)
    (i j : Nat) (h_i : i < τ.steps.length) (h_j : j < τ.steps.length)
    (h_neq : i ≠ j)
    (ν : Nullifier)
    (h_in_i : ν ∈ inputNullifiersOfStep (τ.preStateAt i) (τ.steps.get ⟨i, h_i⟩).fst)
    (h_in_j : ν ∈ inputNullifiersOfStep (τ.preStateAt j) (τ.steps.get ⟨j, h_j⟩).fst) :
    False := by
  -- The headline dispatches on i < j vs. j < i; in each branch, case-analyze
  -- the transition kinds at the two positions. We package the dispatch as a
  -- nested helper that handles `i < j` and reuse it for both directions
  -- (swapping the roles in the `j < i` case).
  suffices h : ∀ (a b : Nat) (h_a : a < τ.steps.length) (h_b : b < τ.steps.length),
                 a < b →
                 ∀ (ν : Nullifier),
                   ν ∈ inputNullifiersOfStep (τ.preStateAt a)
                          (τ.steps.get ⟨a, h_a⟩).fst →
                   ν ∈ inputNullifiersOfStep (τ.preStateAt b)
                          (τ.steps.get ⟨b, h_b⟩).fst →
                   False by
    rcases Nat.lt_or_gt_of_ne h_neq with h_lt | h_gt
    · exact h i j h_i h_j h_lt ν h_in_i h_in_j
    · exact h j i h_j h_i h_gt ν h_in_j h_in_i
  intro a b h_a h_b h_lt ν h_in_a h_in_b
  -- Dispatch on transition at `a`.
  match h_t_a : (τ.steps.get ⟨a, h_a⟩).fst with
  | Transition.T_deposit _ _ _ _ =>
      rw [h_t_a] at h_in_a
      simp [inputNullifiersOfStep] at h_in_a
  | Transition.T_l2_block _ _ =>
      rw [h_t_a] at h_in_a
      simp [inputNullifiersOfStep] at h_in_a
  | Transition.T_freeze _ =>
      rw [h_t_a] at h_in_a
      simp [inputNullifiersOfStep] at h_in_a
  | Transition.T_register_pk _ _ _ =>
      rw [h_t_a] at h_in_a
      simp [inputNullifiersOfStep] at h_in_a
  | Transition.T_l1withdraw ctx_a exit_a ep_a lf_a =>
      -- Dispatch on transition at `b`.
      match h_t_b : (τ.steps.get ⟨b, h_b⟩).fst with
      | Transition.T_deposit _ _ _ _ =>
          rw [h_t_b] at h_in_b
          simp [inputNullifiersOfStep] at h_in_b
      | Transition.T_l2_block _ _ =>
          rw [h_t_b] at h_in_b
          simp [inputNullifiersOfStep] at h_in_b
      | Transition.T_freeze _ =>
          rw [h_t_b] at h_in_b
          simp [inputNullifiersOfStep] at h_in_b
      | Transition.T_register_pk _ _ _ =>
          rw [h_t_b] at h_in_b
          simp [inputNullifiersOfStep] at h_in_b
      | Transition.T_l1withdraw ctx_b exit_b ep_b lf_b =>
          exact trace_releases_pairwise_disjoint_inputs_in_family
                  τ hWF a b h_a h_b h_lt ν
                  (Or.inl ⟨⟨ctx_a, exit_a, ep_a, lf_a, Or.inl h_t_a⟩,
                          ⟨ctx_b, exit_b, ep_b, lf_b, Or.inl h_t_b⟩⟩)
                  h_in_a h_in_b
      | Transition.T_recover_msg ctx_b exit_b ep_b lf_b =>
          exact trace_releases_pairwise_disjoint_inputs_in_family
                  τ hWF a b h_a h_b h_lt ν
                  (Or.inl ⟨⟨ctx_a, exit_a, ep_a, lf_a, Or.inl h_t_a⟩,
                          ⟨ctx_b, exit_b, ep_b, lf_b, Or.inr h_t_b⟩⟩)
                  h_in_a h_in_b
      | Transition.T_recover_notes fctx_b =>
          exact trace_releases_pairwise_disjoint_inputs_l1_notes
                  τ hWF h_init_none a b h_a h_b h_lt
                  ctx_a exit_a ep_a lf_a h_t_a fctx_b h_t_b ν h_in_a h_in_b
  | Transition.T_recover_msg ctx_a exit_a ep_a lf_a =>
      match h_t_b : (τ.steps.get ⟨b, h_b⟩).fst with
      | Transition.T_deposit _ _ _ _ =>
          rw [h_t_b] at h_in_b
          simp [inputNullifiersOfStep] at h_in_b
      | Transition.T_l2_block _ _ =>
          rw [h_t_b] at h_in_b
          simp [inputNullifiersOfStep] at h_in_b
      | Transition.T_freeze _ =>
          rw [h_t_b] at h_in_b
          simp [inputNullifiersOfStep] at h_in_b
      | Transition.T_register_pk _ _ _ =>
          rw [h_t_b] at h_in_b
          simp [inputNullifiersOfStep] at h_in_b
      | Transition.T_l1withdraw ctx_b exit_b ep_b lf_b =>
          exact trace_releases_pairwise_disjoint_inputs_in_family
                  τ hWF a b h_a h_b h_lt ν
                  (Or.inl ⟨⟨ctx_a, exit_a, ep_a, lf_a, Or.inr h_t_a⟩,
                          ⟨ctx_b, exit_b, ep_b, lf_b, Or.inl h_t_b⟩⟩)
                  h_in_a h_in_b
      | Transition.T_recover_msg ctx_b exit_b ep_b lf_b =>
          exact trace_releases_pairwise_disjoint_inputs_in_family
                  τ hWF a b h_a h_b h_lt ν
                  (Or.inl ⟨⟨ctx_a, exit_a, ep_a, lf_a, Or.inr h_t_a⟩,
                          ⟨ctx_b, exit_b, ep_b, lf_b, Or.inr h_t_b⟩⟩)
                  h_in_a h_in_b
      | Transition.T_recover_notes fctx_b =>
          exact trace_releases_pairwise_disjoint_inputs_msg_notes
                  τ hWF a b h_a h_b h_lt
                  ctx_a exit_a ep_a lf_a h_t_a fctx_b h_t_b ν h_in_a h_in_b
  | Transition.T_recover_notes fctx_a =>
      match h_t_b : (τ.steps.get ⟨b, h_b⟩).fst with
      | Transition.T_deposit _ _ _ _ =>
          rw [h_t_b] at h_in_b
          simp [inputNullifiersOfStep] at h_in_b
      | Transition.T_l2_block _ _ =>
          rw [h_t_b] at h_in_b
          simp [inputNullifiersOfStep] at h_in_b
      | Transition.T_freeze _ =>
          rw [h_t_b] at h_in_b
          simp [inputNullifiersOfStep] at h_in_b
      | Transition.T_register_pk _ _ _ =>
          rw [h_t_b] at h_in_b
          simp [inputNullifiersOfStep] at h_in_b
      | Transition.T_l1withdraw _ _ _ _ =>
          -- IMPOSSIBLE: T_recover_notes at a (post-freeze) before T_l1withdraw at b
          -- (pre-freeze). Use freeze monotonicity to contradict.
          exfalso
          have h_step_a := WellFormedTrace.step_at τ hWF a h_a
          have h_step_b := WellFormedTrace.step_at τ hWF b h_b
          rw [h_t_a] at h_step_a
          rw [h_t_b] at h_step_b
          have h_freeze_a : ∃ snap, (τ.preStateAt a).portal.freeze = some snap := by
            generalize h_post : τ.preStateAt (a + 1) = s_post at h_step_a
            cases h_step_a with
            | recover_notes _ snap h_freeze _ _ _ _ _ _ _ => exact ⟨snap, h_freeze⟩
          obtain ⟨snap, h_freeze_a_some⟩ := h_freeze_a
          have h_anc : τ.preStateAt a ⊑ τ.preStateAt b :=
            WellFormedTrace.preStateAt_ancestry τ hWF a b (Nat.le_of_lt h_lt)
          have h_freeze_anc := h_anc.2.2.2.2.2.2.2.2.1
          have h_freeze_b_some : (τ.preStateAt b).portal.freeze = some snap :=
            h_freeze_anc snap h_freeze_a_some
          have h_freeze_b_none : (τ.preStateAt b).portal.freeze = none := by
            generalize h_post : τ.preStateAt (b + 1) = s_post at h_step_b
            cases h_step_b with
            | l1withdraw _ _ _ _ h_freeze _ _ _ _ _ _ _ => exact h_freeze
          rw [h_freeze_b_some] at h_freeze_b_none
          exact Option.noConfusion h_freeze_b_none
      | Transition.T_recover_msg ctx_b exit_b ep_b lf_b =>
          -- T_recover_notes at a, T_recover_msg at b, both post-freeze.
          -- Apply trace_releases_pairwise_disjoint_inputs_msg_notes with
          -- positions swapped: msg at b' = a, notes at a' = b. But that requires
          -- a < b at the swapped level — i.e., we need b < a, contradicting h_lt.
          -- Wait: we have a < b. So we want msg-at-`a` becoming `b' < a'` form.
          -- The msg_notes theorem takes (i, j) with i = msg, j = notes, i < j.
          -- Here msg is at b, notes at a, with a < b. So i = msg-at-b, j = notes-at-a,
          -- but i < j requires b < a, which contradicts a < b.
          -- Hence we need to swap positions to apply msg_notes — but a < b is
          -- the wrong order. Let me think: actually we want notes-at-a + msg-at-b
          -- with a < b. msg_notes is: msg at i, notes at j, i < j. We have
          -- notes at a, msg at b, a < b. So this is "notes at smaller position,
          -- msg at larger position." The msg_notes theorem doesn't directly
          -- handle this — it's stated as (msg, notes) at (i, j) with i < j.
          -- We need the reverse: (notes, msg) at (i, j) with i < j.
          --
          -- Use msg_notes with positions swapped: feed it i = b (msg), j = a
          -- (notes), but the precondition i < j requires b < a, which is FALSE
          -- here since a < b.
          --
          -- Actually, the correct application: at trace positions a < b with
          -- notes at a and msg at b, both post-freeze. We can use
          -- recover_msg_recover_notes_inputs_disjoint directly since it doesn't
          -- require any particular ordering between the two events. We just
          -- need the freeze monotonicity to give same archive_root.
          have h_step_a := WellFormedTrace.step_at τ hWF a h_a
          have h_step_b := WellFormedTrace.step_at τ hWF b h_b
          rw [h_t_a] at h_step_a h_in_a
          rw [h_t_b] at h_step_b h_in_b
          simp [inputNullifiersOfStep] at h_in_a h_in_b
          -- Extract snap_b from msg at b and snap_a' from notes at a.
          have h_snap_b :
              ∃ snap_b, (τ.preStateAt b).portal.freeze = some snap_b ∧
                        ctx_b.archive_root = snap_b.archive_root := by
            generalize h_post : τ.preStateAt (b + 1) = s_post at h_step_b
            cases h_step_b with
            | recover_msg _ _ _ _ snap_b h_freeze _ h_archive _ _ _ _ _ _ =>
              exact ⟨snap_b, h_freeze, h_archive⟩
          obtain ⟨snap_b, h_freeze_b, h_archive_b⟩ := h_snap_b
          -- snap at a (notes) lifts via ancestry; same snap by freeze monotonicity.
          have h_anc : τ.preStateAt a ⊑ τ.preStateAt b :=
            WellFormedTrace.preStateAt_ancestry τ hWF a b (Nat.le_of_lt h_lt)
          have h_freeze_anc := h_anc.2.2.2.2.2.2.2.2.1
          have h_archive_a : fctx_a.archive_root = snap_b.archive_root := by
            generalize h_post : τ.preStateAt (a + 1) = s_post at h_step_a
            cases h_step_a with
            | recover_notes _ snap_a' h_freeze_a' h_archive_a' _ _ _ _ _ _ =>
              have h_freeze_a_some : (τ.preStateAt a).portal.freeze = some snap_a' :=
                h_freeze_a'
              have h_at_b_via_a : (τ.preStateAt b).portal.freeze = some snap_a' :=
                h_freeze_anc snap_a' h_freeze_a_some
              have h_snap_eq : snap_a' = snap_b := by
                rw [h_freeze_b] at h_at_b_via_a
                exact (Option.some.inj h_at_b_via_a).symm
              rw [h_archive_a', h_snap_eq]
          have h_same_archive_root : ctx_b.archive_root = fctx_a.archive_root := by
            rw [h_archive_b, h_archive_a]
          have h_valid_b : EnclaveFinalValid (τ.preStateAt b) ctx_b := by
            generalize h_post : τ.preStateAt (b + 1) = s_post at h_step_b
            cases h_step_b with
            | recover_msg _ _ _ _ _ _ _ _ h_valid _ _ _ _ _ => exact h_valid
          obtain ⟨h_meta_msg, _⟩ := enclave_final_canonical_tx_hash _ ctx_b h_valid_b
          exact recover_msg_recover_notes_inputs_disjoint
                  _ _ ctx_b exit_b ep_b lf_b h_step_b
                  _ _ fctx_a h_step_a
                  h_same_archive_root
                  ctx_b.tx_hash ν h_in_b h_meta_msg h_in_a
      | Transition.T_recover_notes fctx_b =>
          exact trace_releases_pairwise_disjoint_inputs_in_family
                  τ hWF a b h_a h_b h_lt ν
                  (Or.inr ⟨⟨fctx_a, h_t_a⟩, ⟨fctx_b, h_t_b⟩⟩)
                  h_in_a h_in_b


end Oxide
