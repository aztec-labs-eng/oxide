import Oxide.Legit

/-!
# §5 Honest transitions — `Step`, `Trace`, `WellFormedTrace`, releases

Per-step replay-protection fragments (`withdrawL1`, `recoverNotes`,
`recoverMsg`, `freezePortal`), the full `Transition` constructor
relation `Step : GlobalState → Transition → GlobalState → Prop`, the
`Trace` record + `WellFormedTrace` predicate that pin what an honest
execution looks like at the trace level, plus the `releaseOf` /
`depositOf` / `actualReleased` / `depositedSum` projections used by
the §8 numerical theorem.

Each `Step` constructor specifies:
  (i)   the trusted-L2 update (archive / msgs / nullifiers slice);
  (ii)  the portal update (locked / replay sets / tee_bindings / freeze);
  (iii) the per-step replay-set guard (refusal of duplicate withdrawals,
        outbox leaves, or forced-exit nullifiers).

The L2 block step is modelled non-deterministically: any post-`l2`
such that `s ⊑ s'` is admissible. This subsumes any committee-
compliant `kpi → effects` derivation under (C1)–(C5) of §2, since
the adversary's free choices only affect what gets *added* to the
monotone slices of `L2Trusted`.

Releases (`T_l1withdraw`, `T_recover_msg`, `T_recover_notes`) emit
`ReleaseEvent`s; `T_deposit` emits `DepositEvent`s; the other three
transitions (`T_l2_block`, `T_freeze`, `T_register_pk`) emit
nothing. `actualReleased τ` and `depositedSum τ` sum the per-event
amounts over the whole trace.
-/

namespace Oxide

open Classical

------------------------------------------------------------------------------
-- ## Per-step replay-protection fragments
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
def recoverNotes (s : PortalState) (nulls : List Nullifier) : Option PortalState :=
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
-- ## §5 Honest transitions (full structure)
------------------------------------------------------------------------------

/-- §5 transition labels. One constructor per step kind. Each carries
    the per-step parameters needed to pin the pre/post state relation:
    payload (recipient / amount), cosig context (`FinalCtx` for the
    L1-cosig steps, `ForcedExitCtx` for the forced-exit path), the
    outbox `(epoch, leafIdx)` for the two outbox-consuming paths, the
    snapshot for `T_freeze`, and the binding for `T_register_pk`. The
    L2 block step carries an opaque `kpi : Bytes` plus the resulting
    trusted L2 slice; the actual committee derivation is out of proof
    scope (§0). -/
inductive Transition where
  /-- L1 deposit: locks `amount` and emits an L1L2Msg with `recipient_hash`
      at `leaf_index`. `kyc` is the (opaque) Predicate KYC token. -/
  | T_deposit (amount : Nat) (recipient_hash : Field)
              (leaf_index : Nat) (kyc : Bytes)
  /-- L2 block step. The committee derives effects from `kpi`; the
      resulting trusted slice is `l2_after`. -/
  | T_l2_block (kpi : Bytes) (l2_after : L2Trusted)
  /-- L1 withdraw via TEE cosig over `ExitFinalDigest`. Disabled
      post-freeze. Records `ExitFinalDigest` in `withdrawals_spent` and
      consumes the `(epoch, leafIdx)` outbox leaf. -/
  | T_l1withdraw (ctx : FinalCtx) (exit : ExitMsg)
                 (epoch : Nat) (leafIdx : Nat)
  /-- Post-freeze recovery for an L2 withdrawal initiated before the
      freeze: outbox consume + cosig anchored at the frozen archive
      root. Does *not* update `withdrawals_spent` (only the outbox
      replay set guards this path). -/
  | T_recover_msg (ctx : FinalCtx) (exit : ExitMsg)
                  (epoch : Nat) (leafIdx : Nat)
  /-- Post-freeze recovery for unspent notes: Noir proof + cosig over
      `ForcedExitDigest`. Updates `forced_exit_nullifiers_spent`. -/
  | T_recover_notes (fctx : ForcedExitCtx)
  /-- One-shot freeze: snapshot the rollup's last proven state and
      disable normal `T_l1withdraw`. -/
  | T_freeze (snap : FrozenSnap)
  /-- TEE registration: writes `(addr → pk)` into `tee_bindings` and
      emits an L1→L2 propagation message `m`. The two writes are bound
      by the inbox content hash; we abstract that binding here and
      discharge it later. -/
  | T_register_pk (addr : EthAddr) (pk : Field × Field) (m : L1L2Msg)

/-- Apply a successful `T_deposit`: `locked` grows by `m.amount`; the
    L1L2Msg `m` is inserted into the trusted L2 inbox set. All other
    fields unchanged. -/
def applyDeposit (s : GlobalState) (m : L1L2Msg) : GlobalState :=
  { s with
    portal := { s.portal with locked := s.portal.locked + m.amount }
    l2 := { s.l2 with
              l1_to_l2_msgs := fun m' =>
                if m' = m then true else s.l2.l1_to_l2_msgs m' } }

/-- Apply a successful `T_l1withdraw`: `locked` decrements by
    `exit.amount`; the `ExitFinalDigest` is recorded in
    `withdrawals_spent`; the `(epoch, leafIdx)` outbox leaf is recorded
    in `consumed_outbox`. All other fields unchanged. -/
def applyL1Withdraw (s : GlobalState) (ctx : FinalCtx) (exit : ExitMsg)
    (epoch leafIdx : Nat) : GlobalState :=
  let digest := exit_final_digest ctx.archive_root
                  (withdrawal_digest ctx.tx_hash exit.message_hash)
                  exit.message_hash
  { s with
    portal := { s.portal with
                  locked := s.portal.locked - exit.amount
                  withdrawals_spent := fun d =>
                    if d = digest then true else s.portal.withdrawals_spent d
                  consumed_outbox := fun p =>
                    if p = (epoch, leafIdx) then true
                    else s.portal.consumed_outbox p } }

/-- Apply a successful `T_recover_msg`: `locked` decrements; the
    outbox leaf is consumed. (No `withdrawals_spent` update — that
    replay set is for `T_l1withdraw` only.) -/
def applyRecoverMsg (s : GlobalState) (exit : ExitMsg)
    (epoch leafIdx : Nat) : GlobalState :=
  { s with
    portal := { s.portal with
                  locked := s.portal.locked - exit.amount
                  consumed_outbox := fun p =>
                    if p = (epoch, leafIdx) then true
                    else s.portal.consumed_outbox p } }

/-- Apply a successful `T_recover_notes`: `locked` decrements by
    `fctx.amount`; each supplied nullifier is recorded in
    `forced_exit_nullifiers_spent`. -/
def applyRecoverNotes (s : GlobalState) (fctx : ForcedExitCtx) : GlobalState :=
  { s with
    portal := { s.portal with
                  locked := s.portal.locked - fctx.amount
                  forced_exit_nullifiers_spent := fun ν =>
                    if ν ∈ fctx.nullifiers then true
                    else s.portal.forced_exit_nullifiers_spent ν } }

/-- Apply `T_freeze`: snapshot is recorded in `freeze`. Pre-condition
    enforced by the `Step` constructor (`freeze = none` before). -/
def applyFreeze (s : GlobalState) (snap : FrozenSnap) : GlobalState :=
  { s with portal := { s.portal with freeze := some snap } }

/-- Apply `T_register_pk`: `tee_bindings[addr] := some pk`; the
    propagation L1L2Msg `m` is inserted into the trusted L2 inbox set. -/
def applyRegisterPk (s : GlobalState) (addr : EthAddr) (pk : Field × Field)
    (m : L1L2Msg) : GlobalState :=
  { s with
    portal := { s.portal with
                  tee_bindings := fun a =>
                    if a = addr then some pk else s.portal.tee_bindings a }
    l2 := { s.l2 with
              l1_to_l2_msgs := fun m' =>
                if m' = m then true else s.l2.l1_to_l2_msgs m' } }

/-- §5 honest-step relation. One constructor per `Transition` label;
    pre-state guards (replay sets, freeze / not-freeze, validation
    predicates from §6) live in the constructor premises, post-state
    is fixed by the per-step `apply…` function. -/
inductive Step : GlobalState → Transition → GlobalState → Prop where
  /-- L1 deposit. Pre: not frozen. Post: `m` is in the inbox; locked
      grows by `m.amount`. (`Caps.sol` and KYC are orthogonal to safety
      — §10 — so we don't carry their preconditions in the relation;
      modelling them changes liveness, not solvency.) -/
  | deposit (s : GlobalState) (m : L1L2Msg) (kyc : Bytes) :
      s.portal.freeze = none →
      Step s (Transition.T_deposit m.amount m.recipient_hash m.leaf_index kyc)
             (applyDeposit s m)

  /-- L2 block step. The portal is unchanged; the trusted L2 slice
      evolves to `l2_after`, subject to `s ⊑ s'` (the structural
      monotonicity invariants of §1, which are preserved by any
      committee-compliant derivation under (C1)–(C5)). -/
  | l2_block (s : GlobalState) (kpi : Bytes) (l2_after : L2Trusted) :
      s ⊑ { portal := s.portal, l2 := l2_after } →
      Step s (Transition.T_l2_block kpi l2_after)
             { portal := s.portal, l2 := l2_after }

  /-- L1 withdraw. Pre: not frozen, `EnclaveFinalValid s ctx`,
      `ctx.exit_message_hash = exit.message_hash`, neither replay-set
      slot is set, the bridge has at least `exit.amount` locked, the
      exit's hash is the canonical `getWithdrawContentHash`-equivalent
      of `(recipient, amount)` (the L1 portal's `withdraw` function
      recomputes this from the call args, so any successful step
      satisfies it), and the `(epoch, leafIdx)` pair is the burn tx's
      outbox slot for this exit message (the L1 portal's
      `outbox.consume(epoch, leafIdx, message)` membership check). -/
  | l1withdraw (s : GlobalState) (ctx : FinalCtx) (exit : ExitMsg)
               (epoch leafIdx : Nat) :
      s.portal.freeze = none →
      EnclaveFinalValid s ctx →
      ctx.exit_message_hash = exit.message_hash →
      s.portal.withdrawals_spent
        (exit_final_digest ctx.archive_root
                           (withdrawal_digest ctx.tx_hash exit.message_hash)
                           exit.message_hash) = false →
      s.portal.consumed_outbox (epoch, leafIdx) = false →
      exit.amount ≤ s.portal.locked →
      -- The exit's message hash is the canonical hash of its
      -- `(recipient, amount)` preimage. Mirrors the L1 portal's
      -- `withdraw` flow which recomputes `messageHash :=
      -- getWithdrawContentHash(recipient, amount)` from the call args
      -- before binding it into `ExitFinalDigest`.
      exit.message_hash = canonical_exit_hash exit.recipient exit.amount →
      -- Outbox-membership premise. Mirrors the L1 portal's
      -- `outbox.consume(epoch, leafIdx, message)` membership check,
      -- which asserts the L1 outbox tree at the given slot contains a
      -- leaf matching the recomputed message hash. Combined with
      -- `outbox_slot_unique`, this prevents an adversary from claiming
      -- the same burn tx's exit at two different slots (which the
      -- consumed_outbox replay barrier alone wouldn't block).
      OutboxMembership ctx.tx_hash exit.message_hash epoch leafIdx →
      Step s (Transition.T_l1withdraw ctx exit epoch leafIdx)
             (applyL1Withdraw s ctx exit epoch leafIdx)

  /-- Post-freeze message recovery. Pre: frozen at `snap`, `epoch` is
      ≤ snap's frozen epoch, valid TEE cosig at the frozen archive
      root, outbox leaf not yet consumed, locked sufficient, and
      `exit.message_hash` is the canonical hash of its
      `(recipient, amount)` preimage — same shape as the
      `T_l1withdraw` content-hash check, applied at
      `withdrawPendingMessage` (the post-freeze recovery flow). The
      `EnclaveFinalValid` here is anchored at `ctx.archive_root`,
      which we additionally pin to the frozen snapshot. -/
  | recover_msg (s : GlobalState) (ctx : FinalCtx) (exit : ExitMsg)
                (epoch leafIdx : Nat) (snap : FrozenSnap) :
      s.portal.freeze = some snap →
      epoch ≤ snap.epoch_number →
      ctx.archive_root = snap.archive_root →
      EnclaveFinalValid s ctx →
      ctx.exit_message_hash = exit.message_hash →
      s.portal.consumed_outbox (epoch, leafIdx) = false →
      exit.amount ≤ s.portal.locked →
      -- Same canonical-hash binding as `T_l1withdraw`.
      exit.message_hash = canonical_exit_hash exit.recipient exit.amount →
      -- Same outbox-membership premise as `T_l1withdraw` (the
      -- post-freeze recovery flow shares the L1 outbox check;
      -- `withdrawPendingMessage` calls `outbox.consume` against the
      -- same outbox tree).
      OutboxMembership ctx.tx_hash exit.message_hash epoch leafIdx →
      Step s (Transition.T_recover_msg ctx exit epoch leafIdx)
             (applyRecoverMsg s exit epoch leafIdx)

  /-- Post-freeze note recovery. Pre: frozen at `snap`, `fctx`'s
      archive root matches the snapshot, no nullifier is pre-recorded,
      ECDSA cosig verifies, signer is in `tee_bindings`, Noir verifier
      accepts, locked sufficient. -/
  | recover_notes (s : GlobalState) (fctx : ForcedExitCtx) (snap : FrozenSnap) :
      s.portal.freeze = some snap →
      fctx.archive_root = snap.archive_root →
      -- L1 enforces nonempty nullifier set: `withdrawFrozenNotes` requires
      -- `_nullifiers.length > 0` (TEEPortal.sol line 340 — `EmptyForcedExitNullifiers`).
      -- Required by L6's recovery-side legitimacy chain (no notes → no chain).
      fctx.nullifiers ≠ [] →
      (∀ ν ∈ fctx.nullifiers,
          s.portal.forced_exit_nullifiers_spent ν = false) →
      verify_ecdsa fctx.signer_addr
        (forced_exit_digest fctx.archive_root fctx.amount
                            fctx.recipient fctx.nullifiers)
        fctx.ecdsa_sig →
      s.portal.tee_bindings fctx.signer_addr ≠ none →
      ForcedExitVerifierAccepts fctx.archive_root fctx.amount
                                fctx.recipient fctx.nullifiers →
      fctx.amount ≤ s.portal.locked →
      Step s (Transition.T_recover_notes fctx) (applyRecoverNotes s fctx)

  /-- Freeze. Pre: not yet frozen, **and the snap's archive root
      captures every block in the current trusted archive**. The latter
      premise mirrors the impl: `freeze()` reads the current
      proven-archive root from the rollup contract and copies it into
      `$frozen.archiveRoot`, so every block already in the rollup's
      archive is by construction in `snap.archive_root`'s tree.
      Without this premise, an adversarial trace could call `T_freeze`
      with a stale `archive_root` that misses prior burn txs, breaking
      the pre-freeze vs. post-freeze cross-path disjointness on which
      the §8 injection theorem depends. Post: `freeze = some snap`. -/
  | freeze (s : GlobalState) (snap : FrozenSnap) :
      s.portal.freeze = none →
      (∀ β ∈ s.l2.archive, archive_contains_block β snap.archive_root) →
      Step s (Transition.T_freeze snap) (applyFreeze s snap)

  /-- TEE registration. Pre: address not yet bound (write-once-true).
      Post: binding written + propagation L1L2Msg inserted into the
      inbox. -/
  | register_pk (s : GlobalState) (addr : EthAddr) (pk : Field × Field)
                (m : L1L2Msg) :
      s.portal.tee_bindings addr = none →
      Step s (Transition.T_register_pk addr pk m) (applyRegisterPk s addr pk m)

/-- A trace: an initial state plus a list of (transition, post-state)
    pairs. The final state is the post-state of the last step (or the
    `initial` if no steps). -/
structure Trace where
  initial : GlobalState
  steps : List (Transition × GlobalState)

/-- The state at the *end* of a trace: `initial` if the trace is
    empty, otherwise the post-state of the last step. -/
def Trace.lastState (τ : Trace) : GlobalState :=
  match τ.steps.getLast? with
  | some p => p.snd
  | none => τ.initial

/-- Well-formed trace: each step is an honest `Step` from the previous
    post-state. Defined inductively as: empty traces are well-formed;
    appending `(t, s_next)` requires `Step (lastState τ) t s_next`. -/
inductive WellFormedTrace : Trace → Prop where
  | nil (s : GlobalState) : WellFormedTrace ⟨s, []⟩
  | snoc (τ : Trace) (t : Transition) (s_next : GlobalState) :
      WellFormedTrace τ →
      Step τ.lastState t s_next →
      WellFormedTrace ⟨τ.initial, τ.steps ++ [(t, s_next)]⟩

/-- Which release path produced an event. Determines which replay-set
    key to consult (`withdrawals_spent`, `consumed_outbox`, or
    `forced_exit_nullifiers_spent`). -/
inductive ReleasePath where
  | l1withdraw
  | recover_msg
  | recover_notes
deriving DecidableEq, Inhabited

/-- The replay-set key associated with a release event. The L7
    containment proof reasons that distinct successful releases use
    distinct identifiers — by `L8a` / `L8b` / `L6a` (replay-set
    monotonicity) and the per-path uniqueness of the underlying
    chain. -/
inductive ReleaseIdentifier where
  /-- `T_l1withdraw`: `ExitFinalDigest`. -/
  | byDigest (d : Hash)
  /-- `T_recover_msg`: outbox `(epoch, leafIdx)`. -/
  | byOutbox (epoch leafIdx : Nat)
  /-- `T_recover_notes`: the nullifier list. -/
  | byNullifiers (ns : List Nullifier)
deriving Inhabited

/-- A release event extracted from a release transition: which path,
    who got paid, how much, and what replay-set key locked the path. -/
structure ReleaseEvent where
  path : ReleasePath
  recipient : EthAddr
  amount : Nat
  identifier : ReleaseIdentifier
deriving Inhabited

/-- A deposit event extracted from a `T_deposit` transition. -/
structure DepositEvent where
  amount : Nat
  recipient_hash : Field
  leaf_index : Nat
deriving Inhabited

/-- Extract a release event from a transition. The three release
    paths produce `some`; everything else `none`. -/
def releaseOf : Transition → Option ReleaseEvent
  | Transition.T_deposit _ _ _ _ => none
  | Transition.T_l2_block _ _ => none
  | Transition.T_l1withdraw ctx exit _ _ =>
      some { path := ReleasePath.l1withdraw,
             recipient := exit.recipient,
             amount := exit.amount,
             identifier := ReleaseIdentifier.byDigest
               (exit_final_digest ctx.archive_root
                                  (withdrawal_digest ctx.tx_hash exit.message_hash)
                                  exit.message_hash) }
  | Transition.T_recover_msg _ exit epoch leafIdx =>
      some { path := ReleasePath.recover_msg,
             recipient := exit.recipient,
             amount := exit.amount,
             identifier := ReleaseIdentifier.byOutbox epoch leafIdx }
  | Transition.T_recover_notes fctx =>
      some { path := ReleasePath.recover_notes,
             recipient := fctx.recipient,
             amount := fctx.amount,
             identifier := ReleaseIdentifier.byNullifiers fctx.nullifiers }
  | Transition.T_freeze _ => none
  | Transition.T_register_pk _ _ _ => none

/-- Extract a deposit event from a transition (only `T_deposit`
    produces `some`). -/
def depositOf : Transition → Option DepositEvent
  | Transition.T_deposit amount rh leaf _ =>
      some { amount := amount, recipient_hash := rh, leaf_index := leaf }
  | _ => none

/-- The list of releases over a trace, in chronological order. -/
def releases (τ : Trace) : List ReleaseEvent :=
  τ.steps.filterMap (fun p => releaseOf p.fst)

/-- The list of deposits over a trace, in chronological order. -/
def deposits (τ : Trace) : List DepositEvent :=
  τ.steps.filterMap (fun p => depositOf p.fst)

/-- Σ release.amount over a trace. -/
def actualReleased (τ : Trace) : Nat :=
  (releases τ).foldl (fun acc r => acc + r.amount) 0

/-- Σ deposit.amount over a trace. -/
def depositedSum (τ : Trace) : Nat :=
  (deposits τ).foldl (fun acc d => acc + d.amount) 0

end Oxide
