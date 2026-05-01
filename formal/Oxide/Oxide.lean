import Oxide.Crypto
import Oxide.State
import Oxide.Validation
import Oxide.Legit
import Oxide.Transitions
import Oxide.PerPathLemmas
import Oxide.SkolemAxioms
import Oxide.TraceInduction
import Oxide.BridgeSolvency
import Oxide.InputDisjointness
import Oxide.Authentication

/-!
# Oxide Bridge Soundness — Lean 4 Formalization

This umbrella module imports every section file. The three
load-bearing theorems live in `Authentication.lean`
(`authentication`), `BridgeSolvency.lean` (`bridge_solvency`), and
`InputDisjointness.lean` (`releases_pairwise_disjoint_inputs`):

1. **`bridge_solvency`** (numerical form): for every reachable trace
   τ from initial state, `actualReleased τ ≤ depositedSum τ` — no
   money is created from nothing. Trust footprint: `propext +
   Quot.sound` only.
2. **`releases_pairwise_disjoint_inputs`**: for two distinct release
   events at any well-formed-trace positions, the input-nullifier
   sets are disjoint. Trust footprint: the cryptographic / committee
   axioms plus the Skolem axioms in `SkolemAxioms.lean`.
3. **`authentication`** (injection form, sorry-free): for every
   release in a well-formed, note-legit trace, there exists a
   `LegitExit` chain matching the released `(recipient, amount)`,
   AND distinct releases consume disjoint inputs. Trust footprint:
   as #2 plus the splice sub-axioms in `Authentication.lean`
   (`cosig_op_recovery`, `enclave_note_valid_implies_legit`,
   `created_silo_in_tee_notes_implies_legit`). The "rightful owner"
   property is the `Legit` inductive — every release goes to whoever
   currently controls a note that traces, through any number of
   honest L2 transfers, back to an honest L1 deposit.

The §8 liveness corollary (every depositor with unspent legitimate
notes retains an executable recovery path) is **not** proved here.

## Modelling level

We model the system one level shy of full bit-level fidelity:

* **Cryptographic primitives** (Grumpkin-Schnorr-Poseidon2 on L2,
  Secp256k1 ECDSA on L1, sha-256, poseidon2, Merkle membership) are
  *opaque oracles* with axioms about their behaviour
  (`grumpkin_schnorr_unforgeable`, `ecdsa_unforgeable`,
  `sha256_collision_free`, `poseidon2_collision_free`,
  `merkle_monotone`). Cryptographic soundness is out of proof scope.
* **Trusted L2 state** (the committee-guaranteed slice: L1L2Msg tree,
  archive, public-data tree, dedup'd nullifier tree, tx_effects) is
  taken as ground truth modulo the committee correctness rules
  (C1)–(C5).
* **Adversary**: each L2 block step lets the adversary pick an arbitrary
  `kpi` subject to (C1)–(C5); modelled via a non-deterministic step
  relation rather than a function.
* **TEE discipline**: a §0 trust assumption — the TEE only issues
  Schnorr attestations for operations satisfying the relevant
  `Enclave*Valid` predicates. This is the load-bearing assumption that
  the splice sub-axioms encode.

## File layout

```
Crypto.lean            §0 abstract types, §3 oracles, §3.5 coercions, §4 objects
State.lean             §1 state + StateAncestor (⊑)
Validation.lean        §6 validation predicates (Enclave{Note,Spend,Exit,Claim,
                       ForcedExit,Final}Valid + atoms + OperationContext)
Legit.lean             §7 Legit / LegitExit inductives
Transitions.lean       §5 honest transitions, traces, well-formed, releases
PerPathLemmas.lean     §9 L8 / L3 / L6 / L1 / L5 + monotonicity helpers
SkolemAxioms.lean      Burn-tx witness recovery, op-context recovery,
                       LegitTrace, frozen-tree binding, pairwise distinctness
                       foundations (helpers around the Skolem axioms)
TraceInduction.lean    §9 L7 + trace-induction infrastructure +
                       solvency_invariant
BridgeSolvency.lean    §8 numerical bridge_solvency theorem
InputDisjointness.lean Per-Step pairwise disjointness +
                       releases_pairwise_disjoint_inputs (trace-level)
Authentication.lean    Cosig release legitimacy splice + §8 authentication
                       theorem
Oxide.lean             this file — umbrella that imports everything
```

Open work — both spec-side robustness and impl-side gaps — lives in
`formal/TODO.md`. New readers should start with `formal/README.md`.
-/
