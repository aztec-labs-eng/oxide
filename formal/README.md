# Oxide Bridge — Formal Soundness Proof

This directory contains the Lean 4 formalization of the Oxide L1 bridge's
soundness claims. **`Oxide/Oxide.lean` is the source of truth** for the
spec; this README is an orientation, and `TODO.md` tracks open work.

## What is proved

Three load-bearing theorems live in `Oxide/Oxide.lean`:

1. **`bridge_solvency`** — *"the bridge cannot pay out more than was
   deposited."* Numerical conservation:

   ```text
   ∀ τ, WellFormedTrace τ →
        τ.initial.portal.locked = 0 →
        actualReleased τ ≤ depositedSum τ
   ```

   Trust footprint: `propext + Quot.sound` (Lean core only).

2. **`releases_pairwise_disjoint_inputs`** — *"distinct release events
   consume distinct input notes."* The pairwise-disjointness side of
   §8's injection form. Trust footprint: cryptographic / committee
   axioms plus the Skolem axioms from Milestones B / F / G.

3. **`authentication`** — *"every L1 release goes to the rightful
   owner of a legit note chain."* The §8 injection form, sorry-free:
   per-release `LegitExit` chain matching `(recipient, amount)`, plus
   pairwise input disjointness. Trust footprint: as #2 plus the
   Milestone-I sub-axioms (`cosig_op_recovery`,
   `enclave_note_valid_implies_legit`,
   `created_silo_in_tee_notes_implies_legit`).

"Rightful owner" is the conclusion of the `Legit` inductive in `§7`:
either a depositor whose claim hasn't been spent (`Legit.claim`), or
anyone who received the note through a chain of TEE-attested L2
transfers from such a deposit (`Legit.spend`).

## Trust footprint, summarized

The proof is unconditional on the rows below; it is conditional on the
"impl-side" rows in `TODO.md` Part B. See `TODO.md` for the full
breakdown.

| Layer          | Trust assumption                                                                                                                                                 |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Lean core      | `propext`, `Quot.sound`, `Classical.choice`                                                                                                                      |
| Cryptographic  | `sha256_collision_free`, `poseidon2_collision_free`, `grumpkin_schnorr_unforgeable`, `ecdsa_unforgeable`, `merkle_monotone`                                      |
| Committee      | `committee_nullifier_uniqueness` (C1) + the (C2)–(C5) committee correctness rules                                                                                |
| Noir verifier  | `forced_exit_verifier_sound` (the in-spec circuit must satisfy this; the actual circuit doesn't yet exist — see `TODO.md` B-7)                                   |
| TEE discipline | The TEE only issues Schnorr attestations for operations satisfying the relevant `Enclave*Valid` predicates                                                       |
| Skolemizations | A handful of B / C / E / F / G / I axioms bundling structural recovery from cosigs + log faithfulness; each is a stop-and-flag candidate documented in `TODO.md` |

`bridge_solvency`'s footprint is **only** the Lean core row. The other
rows enter via `authentication`.

## Threat model

- The adversary fully controls private kernel circuits; private circuit
  soundness bugs are part of the model. Any check that lives only as a
  private-circuit constraint is **not** load-bearing.
- The adversary picks `kpi : PrivateToPublicKernelCircuitPublicInputs`
  per L2 block, subject only to committee correctness (C1)–(C5).
- The TEE is in the trust base only modulo it correctly enforcing every
  premise of every `Enclave*Valid` predicate at attestation time.
- Cryptographic primitives are assumed sound (classical, non-quantum
  adversary).
- L1 finality, `UNDERLYING` ERC-20 well-behavedness, and L1 governance
  honesty are out-of-model assumptions.

The §8 liveness corollary (every depositor with unspent legitimate notes
retains a recovery path) is **not** in scope.

## File layout

```
formal/
├── lakefile.lean      Lake build config (no mathlib dependency)
├── lean-toolchain     pinned to leanprover/lean4:v4.12.0
├── Oxide/
│   └── Oxide.lean     the entire proof, organized by §-section markers
├── TODO.md            two-part work plan: spec/Lean (Part A) + impl gaps (Part B)
└── README.md          this file
```

`Oxide.lean` is internally organized by `§N`-section markers
(`§0`–`§12`) which map roughly to: §0 abstract, §1 state + ancestry,
§3 crypto oracles, §4 crypto objects, §5 transitions / traces, §6
validity predicates, §7 `Legit` / `LegitExit`, §8 the bridge solvency
theorem and its injection form, §9 per-path lemmas (L1a, L1b, L3, L5,
L6a, L6, L7, L8a, L8b), §12 stop-points / load-bearing items.

## Build

```sh
cd formal/
lake build
```

(Requires `elan`; see <https://leanprover-community.github.io/get_started.html>.)

The build is clean; `#print axioms authentication` lists the trust
footprint above.

## Open work

See `TODO.md`. The two parts:

- **Part A — Spec / Lean robustness**: shrinking the trust footprint of
  the Lean theorems, decomposing bundled axioms, structurally
  discharging axioms where possible.
- **Part B — Implementation gaps**: properties the impl should enforce
  but does not (top priority: B-1, the missing `tee_notes` extractor;
  followed by B-2 through B-7 for known divergences and the systematic
  B-Audit enumeration).

The headline theorem `theorem authentication` is **vacuous on the
production deployment** until Part B is closed (specifically, until the
trace-IH `LegitTrace τ` hypothesis can actually be discharged for
production traces — which requires the impl to enforce every premise
of `Legit.spend` / `Legit.claim` / `Enclave*Valid` at attestation
time).

