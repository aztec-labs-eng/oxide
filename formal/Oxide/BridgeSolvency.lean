import Oxide.TraceInduction

/-!
# §8 Bridge solvency — the headline numerical theorem

The numerical-corollary form of §8: for every honest trace `τ`
starting from an initial state with `locked = 0`, the cumulative L1
release amount is bounded by the cumulative L1 deposit amount.

Trust footprint: `propext + Quot.sound` only (Lean core). The
cryptographic / committee / Noir-verifier axioms are *not* exercised
in this form; they enter via the injection / authentication
theorems downstream.
-/

namespace Oxide

open Classical

------------------------------------------------------------------------------
-- ## §8 Bridge solvency — the headline theorem
------------------------------------------------------------------------------

/-- §8 Bridge solvency (numerical-corollary form). For every honest
    trace `τ` starting from an *initial state* (the bridge has no
    pre-existing locked balance), the cumulative L1 release amount is
    bounded by the cumulative L1 deposit amount.

    The "from initial state" framing of §8 is encoded as
    the explicit hypothesis `τ.initial.portal.locked = 0`. Without
    this assumption an adversary could construct a trace whose initial
    state already carries `locked > 0`, against which `actualReleased`
    would be trivially below `depositedSum + initial.locked` but not
    below `depositedSum` itself. The hypothesis pins the genesis state
    to the deployment-time `TEEPortal.sol` state in which `locked = 0`
    by default (the portal contract has no constructor that pre-funds
    `locked`; it grows only via `T_deposit`).

    Proof: from `solvency_invariant`,
        actualReleased τ + last.locked = depositedSum τ + initial.locked.
    With `initial.locked = 0` this reduces to
        actualReleased τ + last.locked = depositedSum τ,
    and `last.locked ≥ 0` (Nat) gives `actualReleased τ ≤ depositedSum τ`.

    What this discharges (§8): the *numerical-form*
    headline — `actualReleased τ ≤ depositedSum τ`, equivalently
    `Σ deposits − Σ releases ≥ 0`. §8 also states the
    *injection form*:
        ∃ φ : releases τ → disjoint LegitExit chains,
        with φ(i).amount = amt_i and φ(i).recipient = recipient_i,
    which implies the numerical form but is strictly stronger. The
    conditional lemmas L5 (`L5_l1withdraw_legit_exit`,
    `recover_msg_legitimacy`) and L6 (`recover_notes_legitimacy`,
    `L6_partition_disjoint_inputs`) are precisely the per-step
    legitimacy + disjointness witnesses that compose into φ; the
    composition itself lives in `InputDisjointness.lean` and
    `Authentication.lean`.

    The numerical form already discharges the "no missing money"
    safety claim in the form callers actually consume on L1 (the
    portal cannot pay out more than has been escrowed). The injection
    form additionally rules out cross-depositor accounting shuffles
    within the conservation budget (the §8 "no money diverted"
    statement). Both proofs depend on the §0 trust footprint; only
    the injection form additionally invokes the conditional L5 / L6 /
    L7 lemmas. -/
theorem bridge_solvency :
    ∀ (τ : Trace),
      WellFormedTrace τ →
      τ.initial.portal.locked = 0 →
      actualReleased τ ≤ depositedSum τ := by
  intro τ hWF hInit
  -- Strong invariant from `solvency_invariant`:
  --   actualReleased τ + last.locked = depositedSum τ + initial.locked
  have h := solvency_invariant τ hWF
  -- Pin initial.locked = 0 by hypothesis.
  rw [hInit, Nat.add_zero] at h
  -- h : actualReleased τ + last.locked = depositedSum τ
  -- Drop the non-negative `last.locked` to get the inequality.
  omega

end Oxide
