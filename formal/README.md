# Oxide Bridge — Lean Soundness Proof (v0.1)

This is a Lean 4 formalization targeting the bridge-solvency theorem in
`../FORMAL_SPEC.md` §8: the L1 portal cannot be drained beyond what was
honestly deposited, even when the adversary controls the private kernel.

The formal spec and this Lean encoding are the source of truth for
correctness. The implementation's job is to refine them — gaps where
the implementation falls short of the spec are tracked in
`../FORMAL_SPEC.md` §12.

## Layout

```
formal/
├── lakefile.lean      -- Lake build config (no mathlib dependency)
├── lean-toolchain     -- pinned to leanprover/lean4:v4.12.0
├── Oxide/
│   └── Oxide.lean     -- the entire proof, organized by FORMAL_SPEC.md section
├── TODO.md            -- granular work list
└── README.md          -- this file
```

Build with:

```sh
cd formal/
lake build
```

(Requires `elan`; see <https://leanprover-community.github.io/get_started.html>.)

## What is proved (v0.1)

| Lemma | Status | Notes |
|-------|--------|-------|
| **L8a** `L8a_records_withdrawal` / `L8a_replay_rejected` / `L8a_no_double_withdraw` | ✅ proved | `withdrawals_spent` is monotone; replays of an already-spent `ExitFinalDigest` are rejected. |
| **L8b** `L8b_records_forced_exit` / `L8b_replay_rejected` / `L8b_no_double_forced_exit` | ✅ proved | `forced_exit_nullifiers_spent` is monotone; a nullifier consumed once cannot be consumed again. |
| **L6a** `L6a_records_outbox` / `L6a_replay_rejected` / `L6a_no_double_consume` | ✅ proved | `consumed_outbox` is monotone for `T_recover_msg`. |
| **L6** `L6_cross_path_disjoint` | ✅ proved | Boolean exclusivity of "frozen-archive includes ν" vs. "frozen-archive excludes ν". The full cross-path partition (`L6_partition`) requires modelling the Noir verifier's non-inclusion contract — left as `True` placeholder. |
| **L3** `L3_req_nulls_unique_tx` | ✅ proved | Discharged via the `committee_nullifier_uniqueness` axiom (C1 of §2). |
| **`StateAncestor.refl` / `.trans`** | ✅ proved | Reflexivity and transitivity of `⊑`. |
| **`Legit.monotone`** | ⚠️ `sorry` | Structural induction on `Legit`; reduces to monotonicity of `s.l2.l1_to_l2_msgs`, `s.l2.nullifiers`, and `enclave_pk_registered_at` along `⊑`. The first two are direct from `⊑`; the third is `enclave_pk_registered_monotone` (axiom). |
| **L1a** `L1a_claim_legit` | ⚠️ `sorry` | Constructor lift via `Legit.claim`; mechanical once the spec atoms inside `EnclaveClaimValid` are unfolded. |
| **L1b** `L1b_spend_legit` | ⚠️ `sorry` | Constructor lift via `Legit.spend` with empty deposits; mechanical once `EnclaveSpendValid`'s atoms unfold. |
| **§8** `bridge_solvency` | ⚠️ `sorry` | Reduces to L1a + L1b + `Legit.monotone` + L5 + L6 + L7 + L8 once those land. |

`#print axioms` confirms the trust footprint. The discharged
double-spend lemmas depend only on Lean core (`propext`, `Quot.sound`).
`L3` adds `committee_nullifier_uniqueness`. `L6_cross_path_disjoint`
depends on **no** axioms. `Legit.monotone` (when proved) will pull in
`enclave_pk_registered_monotone`.

## Stop points

### Spec-internal (load-bearing for the proof)

Closing each in order yields a complete proof of `bridge_solvency`:

1. **`Legit.monotone` + `L1a_claim_legit` + `L1b_spend_legit`.**
   Constructor lifts plus structural induction on `Legit`. The
   induction reduces to monotonicity of the slices `Legit` reads
   (`l1_to_l2_msgs`, `nullifiers`, `enclave_pk_registered_at`) along
   `⊑`. The first two are by definition of `⊑`; the third is
   `enclave_pk_registered_monotone` (axiom; in turn discharges from
   `consume_signer_registration` only ever writing `true`).

2. **Atom expansion.** Fill in the bodies of `addr_preimage_ok`,
   `nsk_ok`, `ancestor_effects_proof_ok`, `siloed_unique_match`,
   `tee_sign_exit_ok`, `tee_sign_exit_chained_ok`,
   `archive_contains_block`, `public_data_root_of`, etc., per
   FORMAL_SPEC §6 / §11. Each reduces to a Merkle-membership /
   Poseidon2-serialization / Schnorr-verify body. Several hours of
   careful Lean work.

3. **L5 (cosig ⇒ `LegitExit`), L7 (per-user containment).** Sketched
   in FORMAL_SPEC §9. Both reduce, given L1a/L1b + `Legit.monotone`,
   to bookkeeping over the inductive `Legit` / `LegitExit` structure.
   L5's chain: `T_l1withdraw` succeeds ⇒ `EnclaveFinalValid` ⇒
   Step-1 EXIT-domain Schnorr ⇒ inputs `Legit` (via `L1b`) ⇒
   `LegitExit`.

4. **L6 cross-path disjointness.** Model the Noir-proof contract for
   `withdrawFrozenNotes` (frozen-archive non-inclusion) and discharge
   `L6_partition` from `frozen_nullifiers` semantics.

### Implementation-side (informational only — not load-bearing for the spec)

The implementation diverges from the spec in a handful of places
documented in `../FORMAL_SPEC.md` §12 (S-1 PXE-head signer-registry
read; S-2 forced-exit non-inclusion against operation anchor; P-1
`add_approved_signer_unchecked`; F-1 `MAX_EXITS = 1`; F-2 no
multi-token bundling). The spec is the source of truth; closing those
deviations is the implementation's job and does not require any
change to the proof. The Lean encoding takes the spec as canonical.

## What changed since v0

The v0 stop-point was a counterexample showing the then-current
`runAfternoon` (`packages/tee/src/phases/afternoon.ts`) accepted any
fabricated note. That code no longer exists; its successor
`TeeSigner.validateSpends` performs the chain-of-attestations check
DESIGN §Transfer specifies. The v0 §12.2 gap is closed.

v0.1 reorganized the spec around two arms of `Legit`:

- **(claim)** — the base case where a note is minted directly from a
  deposit message in `s.l2.l1_to_l2_msgs`. 1-msg-1-note value
  matching, stealth-tag-bound recipient, deposit-nullifier replay
  protection.
- **(spend)** — the inductive step with ≥ 1 input note (each itself
  `Legit s'` for some ancestor `s' ⊑ s`), optional deposits in the
  same operation (multicalls combining `claim` + `transfer` /
  `withdraw`), conservation, and a NOTE-domain Grumpkin-Schnorr
  attestation binding `silo n` and the input/deposit nullifiers.

The L1 obligation correspondingly splits into L1a (claim) and L1b
(spend), and a separate `Legit.monotone` lemma lifts `Legit s' n` to
`Legit s n` along `⊑`.

Other significant additions:

- **`StateAncestor` (`⊑`).** Structural-inclusion relation on
  `GlobalState` capturing every monotone slice (archive prefix,
  `l1_to_l2_msgs`, `nullifiers`, `tee_bindings`, `approved_signers`,
  replay sets). Reflexivity and transitivity proved.
- **Decomposed `EnclaveFinalValid`.** The Step-2 cosig predicate now
  carries explicit atoms for the Step-1 enclave's Schnorr signature
  chain *and* its registration in `approved_signers` at the **archive
  root** (not just the operation anchor) — DESIGN.md:244.
- **`EnclaveExitValid` over `OperationContext`.** Naming disambiguates
  per-spend (`in.creation_effects`) from operation-level
  (`op.created`, `op.deposits`, `op.exits`). Conservation includes
  deposits.
- **Freeze + forced-exit transitions encoded.** L6 / L8 monotonicity
  arguments discharged for the new replay sets.
- **Crypto split.** Grumpkin-Schnorr-Poseidon2 (L2) and Secp256k1
  ECDSA (L1) are distinct oracles, and the parametric `TeeSignedData`
  preimage with `domain ∈ {NOTE, EXIT}` matches the implementation's
  unification of DESIGN's three Schnorr signing patterns.
- **Stealth recipient hash.** `EnclaveClaimValid` now references
  `stealth_recipient_hash(secret, recipient, portal, chainId)` per
  FORMAL_SPEC §11.

## Trust footprint

The proof relies on:

- **Cryptographic axioms** (A1g / A1e / A2 / A3 / A4 in `Oxide.lean`):
  Grumpkin-Schnorr-Poseidon2 unforgeability, Secp256k1 ECDSA
  unforgeability, sha256 + poseidon2 collision-resistance, Merkle
  proof soundness + monotonicity. Standard cryptographic assumptions.
- **Committee uniqueness axiom** (`committee_nullifier_uniqueness`):
  the rollup state-transition function rejects duplicate nullifiers
  in tx effects (FORMAL_SPEC §2 (C1)).
- **`enclave_pk_registered_monotone`** (axiom): the
  `approved_signers` projection of `public_data` only ever extends
  along `⊑`. Discharges from `consume_signer_registration` only
  writing `true` plus (A4); kept axiomatic until the public-data
  subtree is modelled in Lean.

## Next steps (spec-recommended order)

1. **Prove `Legit.monotone`** by structural induction. The
   constructor cases unfold the inductive premises and re-emit them
   at `s` using `⊑`'s component-wise subset relations. Mechanical.
2. **Prove `L1a_claim_legit`** by `Legit.claim` constructor
   application. The hypotheses match the constructor's premises
   one-to-one. Trivial once `EnclaveClaimValid` is unfolded.
3. **Prove `L1b_spend_legit`** by `Legit.spend` constructor
   application with `deposits = []`. Trivial once `EnclaveSpendValid`
   is unfolded.
4. **Expand the §6 atoms** (`addr_preimage_ok`, `nsk_ok`,
   `ancestor_effects_proof_ok`, `tee_sign_exit_ok`, etc.) to their
   Merkle / Poseidon2 / Schnorr bodies.
5. **Prove L5 (cosig ⇒ `LegitExit`) and L7 (per-user containment)**
   as bookkeeping over the inductive `Legit` / `LegitExit` structure.
6. **Discharge L6 cross-path partition** by modelling the
   `withdrawFrozenNotes` Noir-proof contract.
7. **`bridge_solvency` falls out** by induction on trace length.
