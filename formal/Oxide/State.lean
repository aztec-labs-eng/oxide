import Oxide.Crypto

/-!
# Global state and the `⊑` ancestry relation

The on-L1 portal contract storage (`PortalState`), the
committee-guaranteed slice of L2 state (`L2Trusted`), the combined
`GlobalState`, and the structural ancestry relation `s' ⊑ s` capturing
the monotone evolution of every slice.
-/

namespace Oxide

open Classical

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
  archive_root : MRoot
  epoch_out_hash : Field
deriving Inhabited

/-- Caps state — orthogonal to safety (bounds liveness, not solvency). -/
structure CapsState where
  per_tx_limit : Nat
  global_limit : Nat
  rate_limit : Nat
deriving Inhabited

/-- Tx effects derived deterministically from `kpi` by the committee.
    Includes the four `oxideTee*` DA logs: they are *projections* of
    the tx's `private_logs` payload, fixed at the time
    `kpi → tx_effects` runs. The committee guarantees `private_logs`
    integrity (per §2 (C1)–(C5)), so these fields inherit that integrity.

    Per §11, the DA logs are emitted as **four separate
    private logs** by `AssertedTokenContract.publish_da` (`main.nr:189-221`)
    and extracted by `find_tagged_da_component`'s "exactly one of each
    tag" rule. We model the *post-extraction* shape: a successfully-
    extracted log is exactly one value of the typed shape below; if the
    creating tx published zero or two-or-more of any tag, the
    corresponding field is empty / `none` (the validator-side
    `find_tagged_da_component` rejects the tx, so downstream predicates
    fail safely). -/
structure TxEffects where
  block_hash : BlockHash
  /-- nullifiers emitted in this tx (uniqueness enforced by the committee). -/
  nullifiers : List Nullifier
  /-- siloed note hashes emitted in this tx. -/
  notes : List Field
  /-- L2→L1 exit message hashes emitted in this tx. -/
  l2_to_l1_msgs : List Hash
  /-- `oxideTeeRequiredNullifiers` DA log payload (`MAX_EFFECTS = 10`,
      zero-padded in the impl; we model the un-padded list). Mirrors
      `da.nr::TEE_REQUIRED_NULLIFIERS_DA_TAG` /
      `da_extractors.ts::extractRequiredNullifiers`. Empty list when no
      such log was extracted (DoS-safe — `validate_required_nullifiers`
      then trivially succeeds with an empty premise). -/
  tee_required_nullifiers : List Nullifier
  /-- `oxideTeeNotes` DA log payload — siloed note hashes the tx binds
      itself to (`MAX_EFFECTS = 10`, zero-padded). Mirrors
      `da.nr::TEE_NOTES_DA_TAG` / `da_extractors.ts::extractTeeNotes`. -/
  tee_notes : List Field
  /-- `oxideTeeMetadata` DA log payload — `(signer pkX, signer pkY,
      metadata_anchor_block_hash)`. Mirrors `da.nr::TEEMetadata` /
      `da_extractors.ts::extractMetadata`. `none` when extraction
      failed (zero or multiple metadata logs in the tx). -/
  tee_metadata : Option (Field × Field × BlockHash)
  /-- `oxideTeeExitMessageHashes` DA log payload (`MAX_EXITS = 1` today
      per §12.F-1; we model the un-padded list to be future-proof).
      Mirrors `da.nr::TEE_EXIT_MESSAGE_HASHES_DA_TAG` /
      `da_extractors.ts::extractExitMessageHashes`. -/
  tee_exit_message_hashes : List Hash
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
  /-- `$isForcedExitNullifierSpent`: replay set for `T_recover_notes`.
      Keyed by the L2 nullifier identity (a 32-byte field element on the
      L1 side; same bytes either way). -/
  forced_exit_nullifiers_spent : Nullifier → Bool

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
        s.portal.forced_exit_nullifiers_spent ν = true) ∧
  -- Outbox-consumption set: monotone. Once a slot has been consumed by
  -- `T_l1withdraw` / `T_recover_msg`, it stays consumed.
  -- `applyL1Withdraw` / `applyRecoverMsg` only set entries to true;
  -- other `apply*` functions don't touch `consumed_outbox`. This
  -- monotonicity is what threads "two distinct successful releases at
  -- the same outbox slot contradict each other" through trace
  -- induction.
  (∀ p, s'.portal.consumed_outbox p = true → s.portal.consumed_outbox p = true) ∧
  -- Freeze: monotone. Once frozen at `snap`, the bridge stays frozen at
  -- the *same* `snap` (the freeze is one-shot per `Step.freeze`'s
  -- premise). This is what lets pre-freeze `T_l1withdraw` events' burn
  -- txs propagate into the freeze snapshot's archive, closing the
  -- cross-path `T_l1withdraw` × `T_recover_notes` disjointness
  -- argument.
  (∀ snap, s'.portal.freeze = some snap → s.portal.freeze = some snap) ∧
  -- L2 bridge: invariant (one-shot init field; pinned at deploy time)
  s'.portal.l2_bridge = s.portal.l2_bridge

@[inherit_doc StateAncestor]
infix:50 " ⊑ " => StateAncestor

/-- Reflexivity of `⊑`. -/
theorem StateAncestor.refl : ∀ s : GlobalState, s ⊑ s := by
  intro s
  refine ⟨List.prefix_rfl, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_⟩
  · intro _ h; exact h
  · intro _ h; exact h
  · intro _ h; exact h
  · intro _ _; rfl
  · intro _ h; exact h
  · intro _ h; exact h
  · intro _ h; exact h
  · intro _ h; exact h
  · rfl

/-- Transitivity of `⊑`. -/
theorem StateAncestor.trans : ∀ s₁ s₂ s₃ : GlobalState,
    s₁ ⊑ s₂ → s₂ ⊑ s₃ → s₁ ⊑ s₃ := by
  intro s₁ s₂ s₃ h₁₂ h₂₃
  obtain ⟨ha₁, hp₁, hm₁, hn₁, ht₁, hw₁, hf₁, hco₁, hfr₁, hb₁⟩ := h₁₂
  obtain ⟨ha₂, hp₂, hm₂, hn₂, ht₂, hw₂, hf₂, hco₂, hfr₂, hb₂⟩ := h₂₃
  refine ⟨?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_⟩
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
  · intro p h; exact hco₂ p (hco₁ p h)
  · intro snap h; exact hfr₂ snap (hfr₁ snap h)
  · exact hb₁.trans hb₂

end Oxide
