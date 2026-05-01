import Oxide.SkolemAxioms

/-!
# §9 L7 + trace-induction infrastructure for §8

The §9 L7 per-user-containment bookkeeping (release-sum equality
under any matching φ : releases → ExitMsg), plus the list-arithmetic
helpers (`foldl_amount_init`, `foldl_amount_append`,
`Trace_lastState_snoc`) and the `solvency_invariant` theorem that
`bridge_solvency` consumes.

The L5/L6/L7 conditional lemmas in `PerPathLemmas.lean` are *not*
exercised in the numerical-inequality form of §8; they are however
the load-bearing pieces of the *injection* form (every release ↦ a
disjoint `LegitExit` chain), which is wired up via
`solvency_invariant` plus the per-step legitimacy lemmas as a
separate proof effort. The numerical corollary `actualReleased τ ≤
depositedSum τ` (under `τ.initial.portal.locked = 0`) follows from
the invariant alone — every honest `Step` either:

  (deposit)        adds the same amount to `locked` and `depositedSum`;
  (l2 / freeze /
   register_pk)    no L1 movement, locked unchanged;
  (l1withdraw /
   recover_msg)    decrements `locked` by `exit.amount` (well-defined
                   by `exit.amount ≤ s.portal.locked`), adds the same
                   to `actualReleased`;
  (recover_notes)  same shape with `fctx.amount`.
-/

namespace Oxide

open Classical

------------------------------------------------------------------------------
-- ## §9 L7 — per-user containment
--
-- L7's target:
--   ∀ τ (a : EthAddr).
--     (Σ release ∈ releases τ with release.recipient = a, release.amount)
--     ≤ (Σ chain ∈ LegitExit-chains-in-τ-terminating-at a, chain.amount).
--
-- The "≤ chain sum" form involves a sum over "all `LegitExit` chains
-- in τ terminating at recipient `a`" — a notion that's not
-- structurally enumerable in our model (LegitExit chains are
-- existential per release, not first-class trace-derived values).
-- Trace induction supplies the φ injection (releases → LegitExit
-- chains, with matching amount/recipient) directly; the per-user
-- inequality then reduces to **list-arithmetic bookkeeping**:
-- per-user release sum = per-user φ-image sum (under the matching
-- property), and the φ-image sum is by construction ≤ whatever
-- broader chain-sum the §8 statement names.
--
-- This section provides:
--
--   (1) `actualReleasedTo τ a` — per-user release sum projection.
--   (2) `foldl_add_amount_congr` — list-arithmetic helper: a foldl
--       sum is invariant under per-element rewrites that preserve
--       the projected value.
--   (3) `L7_per_user_release_sum_eq` — per-user release sum equals
--       per-user mapped sum under any matching φ.
--   (4) `L7_total_release_sum_eq` — total (unfiltered) corollary,
--       used by §8's headline numerical inequality.
--
-- The trace-level chain-distinctness side of L7 (two distinct
-- successful releases use distinct replay-set identifiers ⇒
-- distinct underlying `LegitExit` chains) is naturally a
-- trace-induction obligation; it lives in `InputDisjointness.lean`.
------------------------------------------------------------------------------

/-- Per-user release sum: total amount released to recipient `a`
    across all release events in trace `τ`. -/
def actualReleasedTo (τ : Trace) (a : EthAddr) : Nat :=
  ((releases τ).filter (fun r => decide (r.recipient = a))).foldl
    (fun acc r => acc + r.amount) 0

/-- A `foldl`-sum over a list is invariant under per-element
    rewrites that preserve the projected value. The accumulator is
    generalised so the inductive case can re-apply the IH after one
    fold step. -/
private theorem foldl_add_amount_congr
    (rs : List ReleaseEvent) (f g : ReleaseEvent → Nat)
    (h : ∀ r ∈ rs, f r = g r) (init : Nat) :
    rs.foldl (fun acc r => acc + f r) init
    = rs.foldl (fun acc r => acc + g r) init := by
  induction rs generalizing init with
  | nil => rfl
  | cons r rs ih =>
    simp only [List.foldl_cons]
    have hr : f r = g r := h r (List.mem_cons_self _ _)
    rw [hr]
    apply ih
    intro r' hr'
    exact h r' (List.mem_cons_of_mem _ hr')

/-- **L7 (per-user release sum equality under matching `φ`)** —
    main bookkeeping content of L7.

    Given a list of release events `rs` and a mapping `φ` from each
    release to an `ExitMsg` (the exit-message field of a `LegitExit`
    chain) such that `(φ r).amount = r.amount` for every `r ∈ rs`,
    the per-recipient release sum equals the per-recipient mapped
    sum.

    Trace induction supplies `φ` as the injection from releases to
    `LegitExit` chains derived per-step via L5
    (`L5_l1withdraw_legit_exit` / `recover_msg_legitimacy`) and L6
    (`recover_notes_legitimacy`). The matching property is provided
    by those lemmas' guarantees on the assembled `LegitExit`'s
    recipient/amount.

    This lemma is the per-user analogue of the chain-sum-equals-
    release-sum identity that bookkeeps §8's release-by-release
    accounting. The "≤ chain sum" form of L7 (release sum bounded
    by all-chains sum) is a trivial consequence: the φ-image is a
    subset of any broader chain set, so its sum is upper-bounded. -/
theorem L7_per_user_release_sum_eq
    (rs : List ReleaseEvent) (φ : ReleaseEvent → ExitMsg)
    (h_amount : ∀ r ∈ rs, (φ r).amount = r.amount)
    (a : EthAddr) :
    (rs.filter (fun r => decide (r.recipient = a))).foldl
        (fun acc r => acc + r.amount) 0
    = (rs.filter (fun r => decide (r.recipient = a))).foldl
        (fun acc r => acc + (φ r).amount) 0 := by
  apply foldl_add_amount_congr
  intro r hr
  -- `r` is in the filtered list ⇒ `r` is in `rs`.
  have hr_in : r ∈ rs := by
    rw [List.mem_filter] at hr
    exact hr.1
  -- `(φ r).amount = r.amount` ⇒ `r.amount = (φ r).amount`.
  exact (h_amount r hr_in).symm

/-- **L7 (total release sum equality under matching `φ`)** —
    unfiltered corollary used by §8's headline numerical
    inequality `actualReleased τ ≤ depositedSum τ`.

    Same matching hypothesis as `L7_per_user_release_sum_eq`, but
    summed over the entire release list. Trace induction uses this
    to translate `actualReleased τ` (the release-sum side of §8)
    into a sum over `LegitExit` chain amounts, which is then bounded
    by the deposit sum via the chains' Legit semantics. -/
theorem L7_total_release_sum_eq
    (rs : List ReleaseEvent) (φ : ReleaseEvent → ExitMsg)
    (h_amount : ∀ r ∈ rs, (φ r).amount = r.amount) :
    rs.foldl (fun acc r => acc + r.amount) 0
    = rs.foldl (fun acc r => acc + (φ r).amount) 0 := by
  apply foldl_add_amount_congr
  intro r hr
  exact (h_amount r hr).symm

/-- Sanity: when the release list is `releases τ` for a trace `τ`,
    `actualReleased τ` is exactly the unfiltered release sum
    (definitional unfolding — included as a named lemma for
    readability at downstream use-sites). -/
theorem actualReleased_eq_foldl (τ : Trace) :
    actualReleased τ = (releases τ).foldl (fun acc r => acc + r.amount) 0 :=
  rfl

------------------------------------------------------------------------------
-- ## Trace-induction infrastructure for §8
--
-- The `bridge_solvency` theorem is closed by a single conservation
-- invariant:
--
--     actualReleased τ + τ.lastState.portal.locked
--   = depositedSum τ + τ.initial.portal.locked
--
-- preserved by every honest `Step`. Helpers below are
-- list-arithmetic bookkeeping for foldl over append.
------------------------------------------------------------------------------

/-- Foldl-amount sum is linear in the initial accumulator: pulling
    `init` out of the foldl turns the start into a `+`. Used to split a
    foldl over `xs ++ ys` into the per-list sums plus the initial offset. -/
private theorem foldl_amount_init {α : Type _} (f : α → Nat) :
    ∀ (xs : List α) (init : Nat),
      xs.foldl (fun acc x => acc + f x) init
      = init + xs.foldl (fun acc x => acc + f x) 0 := by
  intro xs
  induction xs with
  | nil => intro init; simp
  | cons x xs ih =>
    intro init
    simp only [List.foldl_cons]
    rw [ih (init + f x), ih (0 + f x), Nat.zero_add, Nat.add_assoc]

/-- Foldl-amount over `xs ++ ys` splits as the sum of per-list
    foldl-amounts. Combines `List.foldl_append` with `foldl_amount_init`. -/
private theorem foldl_amount_append {α : Type _} (f : α → Nat) (xs ys : List α) :
    (xs ++ ys).foldl (fun acc x => acc + f x) 0
    = xs.foldl (fun acc x => acc + f x) 0
      + ys.foldl (fun acc x => acc + f x) 0 := by
  rw [List.foldl_append]
  exact foldl_amount_init f ys (xs.foldl (fun acc x => acc + f x) 0)

/-- The last state of a trace extended by snoc'ing `(t, s_next)` is `s_next`.
    Standalone helper because `Trace.lastState` is defined via
    `List.getLast?`, which simplifies on `_ ++ [a]` via
    `List.getLast?_concat`. -/
theorem Trace_lastState_snoc
    (τ : Trace) (t : Transition) (s_next : GlobalState) :
    Trace.lastState ⟨τ.initial, τ.steps ++ [(t, s_next)]⟩ = s_next := by
  show (match (τ.steps ++ [(t, s_next)]).getLast? with
        | some p => p.snd
        | none => τ.initial) = s_next
  rw [List.getLast?_concat]

/-- The per-transition release amount: 0 if the transition is not a
    release path, otherwise the release event's amount. Matches
    `releaseOf` in shape — used to keep the `actualReleased_snoc`
    rewrite unconditional (no per-case `releaseOf t = some/none`). -/
@[reducible] def releaseAmountOf (t : Transition) : Nat :=
  match releaseOf t with
  | some r => r.amount
  | none => 0

/-- The per-transition deposit amount: 0 if not `T_deposit`, otherwise
    the deposit's amount. -/
@[reducible] def depositAmountOf (t : Transition) : Nat :=
  match depositOf t with
  | some d => d.amount
  | none => 0

/-- Snoc'ing `(t, s_next)` to a trace adds `releaseAmountOf t` to
    `actualReleased`. Unconditional: no case split on `releaseOf t`
    here — the per-transition reduction happens at the use-site
    after `cases hStep` substitutes `t` with a specific constructor. -/
private theorem actualReleased_snoc
    (τ : Trace) (t : Transition) (s_next : GlobalState) :
    actualReleased ⟨τ.initial, τ.steps ++ [(t, s_next)]⟩
    = actualReleased τ + releaseAmountOf t := by
  unfold actualReleased releases releaseAmountOf
  -- Goal: ((⟨τ.initial, τ.steps ++ ...⟩.steps).filterMap _).foldl _ 0
  --     = (τ.steps.filterMap _).foldl _ 0
  --       + (match releaseOf t with | some r => r.amount | none => 0)
  -- The trace projection `⟨τ.initial, τ.steps ++ ...⟩.steps` is
  -- definitionally `τ.steps ++ ...`.
  rw [List.filterMap_append, foldl_amount_append]
  congr 1
  unfold List.filterMap
  -- After unfold, the goal has `releaseOf (t, s_next).fst`. Use
  -- `dsimp only` to force the projection `(t, s_next).fst → t` and
  -- reduce the inner `[].filterMap _` to `[]`.
  dsimp only
  cases releaseOf t with
  | none => simp
  | some r => simp

/-- Snoc'ing `(t, s_next)` to a trace adds `depositAmountOf t` to
    `depositedSum`. Mirrors `actualReleased_snoc`. -/
private theorem depositedSum_snoc
    (τ : Trace) (t : Transition) (s_next : GlobalState) :
    depositedSum ⟨τ.initial, τ.steps ++ [(t, s_next)]⟩
    = depositedSum τ + depositAmountOf t := by
  unfold depositedSum deposits depositAmountOf
  rw [List.filterMap_append, foldl_amount_append]
  congr 1
  unfold List.filterMap
  dsimp only
  cases depositOf t with
  | none => simp
  | some d => simp

/-- **Solvency invariant** — the load-bearing claim threaded through
    `bridge_solvency`.

    For every well-formed trace τ:

        actualReleased τ + τ.lastState.portal.locked
      = depositedSum τ + τ.initial.portal.locked

    i.e. the bridge's locked balance plus everything ever released
    equals everything ever deposited plus whatever balance the bridge
    started with. Each honest `Step` preserves this equality:

      * `T_deposit` adds `m.amount` to both `locked` and `depositedSum`.
      * `T_l2_block`, `T_freeze`, `T_register_pk` change neither
        `locked`, `actualReleased`, nor `depositedSum`.
      * `T_l1withdraw` / `T_recover_msg` decrement `locked` by
        `exit.amount` and add `exit.amount` to `actualReleased`. The
        `Step`'s `exit.amount ≤ s.portal.locked` premise is what
        `Nat.add_sub_of_le` consumes to recover
        `exit.amount + (locked − exit.amount) = locked`.
      * `T_recover_notes` is the same shape with `fctx.amount`.

    Proof: induction on `WellFormedTrace`, then case analysis on the
    seven `Step` constructors (each closed by `omega` after
    rewriting `actualReleased` / `depositedSum` / `s_next.portal.locked`
    to their concrete forms). -/
theorem solvency_invariant :
    ∀ (τ : Trace),
      WellFormedTrace τ →
      actualReleased τ + τ.lastState.portal.locked
      = depositedSum τ + τ.initial.portal.locked := by
  intro τ hWF
  induction hWF with
  | nil s =>
    -- Empty trace: lastState = initial = s, releases = deposits = []
    -- so actualReleased = depositedSum = 0 and both sides are s.portal.locked.
    rfl
  | snoc τ' t s_next hWF hStep ih =>
    -- Pre-rewrite the snoc'd trace projections:
    --   * `lastState` reduces to `s_next` via `List.getLast?_concat`;
    --   * `actualReleased` grows by `releaseAmountOf t`;
    --   * `depositedSum` grows by `depositAmountOf t`.
    -- After these three rewrites, the goal is purely arithmetic in
    -- `releaseAmountOf t`, `depositAmountOf t`, `s_next.portal.locked`,
    -- and the IH; case-analysis on `hStep` reduces each
    -- `releaseAmountOf` / `depositAmountOf` / `s_next.portal.locked`
    -- to a constant or simple expression, then `omega` closes.
    rw [Trace_lastState_snoc τ' t s_next, actualReleased_snoc τ' t s_next,
        depositedSum_snoc τ' t s_next]
    cases hStep with
    | deposit m kyc _h_freeze =>
      show actualReleased τ' + 0 + (τ'.lastState.portal.locked + m.amount)
            = depositedSum τ' + m.amount + τ'.initial.portal.locked
      omega
    | l2_block kpi l2_after _h_anc =>
      show actualReleased τ' + 0 + τ'.lastState.portal.locked
            = depositedSum τ' + 0 + τ'.initial.portal.locked
      omega
    | l1withdraw ctx exit epoch leafIdx _h_freeze _h_valid _h_eq
                 _h_replay _h_outbox h_amount _h_canonical _h_outbox_mem =>
      show actualReleased τ' + exit.amount
            + (τ'.lastState.portal.locked - exit.amount)
            = depositedSum τ' + 0 + τ'.initial.portal.locked
      omega
    | recover_msg ctx exit epoch leafIdx snap _h_freeze _h_epoch
                  _h_archive _h_valid _h_eq _h_outbox h_amount
                  _h_canonical _h_outbox_mem =>
      show actualReleased τ' + exit.amount
            + (τ'.lastState.portal.locked - exit.amount)
            = depositedSum τ' + 0 + τ'.initial.portal.locked
      omega
    | recover_notes fctx snap _h_freeze _h_archive _h_ne_nulls
                    _h_unspent _h_ecdsa _h_bindings _h_verifier h_amount =>
      show actualReleased τ' + fctx.amount
            + (τ'.lastState.portal.locked - fctx.amount)
            = depositedSum τ' + 0 + τ'.initial.portal.locked
      omega
    | freeze snap _h_freeze _h_archive =>
      show actualReleased τ' + 0 + τ'.lastState.portal.locked
            = depositedSum τ' + 0 + τ'.initial.portal.locked
      omega
    | register_pk addr pk m _h_binding =>
      show actualReleased τ' + 0 + τ'.lastState.portal.locked
            = depositedSum τ' + 0 + τ'.initial.portal.locked
      omega

end Oxide
