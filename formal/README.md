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
| **`Legit.monotone`** | ✅ proved | Case analysis on `Legit` (no induction needed — the spend arm threads its deep ancestor witness through transitivity). Lifts componentwise via `⊑`'s `l1_to_l2_msgs` / `nullifiers` / `l2_bridge`-invariance clauses plus the three monotonicity axioms (`enclave_pk_registered_monotone`, `ancestor_effects_proof_monotone`, `ancestor_chain_monotone`). |
| **L1a** `L1a_claim_legit` | ✅ proved | `spec_e_sign_claim` ⇒ `EnclaveClaimValid` (by-cases on `if-then-else`) ⇒ `Legit.claim` constructor application. |
| **L1b** `L1b_spend_legit` | ✅ proved | `spec_e_sign_note` ⇒ `EnclaveSpendValid` ⇒ `Legit.spend` with `deposits = []`. The deposit-side conjuncts vacuously over the empty list. |
| **Step 0** `Transition` / `Step` / `Trace` / `WellFormedTrace` | 📐 concretized | `Transition` is an inductive over the §5 step labels; `Step` is the honest-transition relation; `Trace` is `{ initial, steps }`; `WellFormedTrace` is inductive (nil + snoc). Replaces the v0.1 opaque shims. |
| **Step 0** `releases` / `deposits` / `actualReleased` / `depositedSum` | 📐 concretized | Per-trace lists via `List.filterMap`; per-trace sums via `foldl`. `bridge_solvency` is now stated against the concrete trace model. |
| **Step 1** `LegitExit` inductive | 📐 concretized | Single `exit` constructor mirroring `Legit.spend`: ≥ 1 input note (each `Legit s'`), co-output `Legit s` witnesses, conservation, all input/deposit nullifiers in `s.l2.nullifiers`, `EnclaveExitValid s op e σ`, plus `e.message_hash = canonical_exit_hash e.recipient e.amount`. Replaces the v0.1 opaque shim. |
| **Step 1** `EnclaveExitValid.monotone` | ✅ proved | Lifts the four conjuncts: `EnclaveSpendValid.monotone` for spends, conservation is state-independent, `tee_sign_exit_ok` rewrites by `l2_bridge` invariance, `enclave_pk_registered_monotone` for the registry atom. |
| **Step 1** `LegitExit.monotone` | ✅ proved | Case analysis on the single `exit` constructor. Chains `s_inner ⊑ s' ⊑ s` by transitivity, reuses `Legit.monotone` for co-output legitimacy, and lifts `EnclaveExitValid` via `EnclaveExitValid.monotone`. |
| **§8** `bridge_solvency` | ⚠️ `sorry` | Reduces to L5 + L6 + L7 + trace-induction bookkeeping (L1a + L1b + `Legit.monotone` + `LegitExit.monotone` + Step 0 trace model are now in hand; Step 2–6 of `TODO.md` are the remaining work). |

`#print axioms` confirms the trust footprint. The discharged
double-spend lemmas depend only on Lean core (`propext`, `Quot.sound`).
`L3` adds `committee_nullifier_uniqueness`. `L6_cross_path_disjoint`
depends on **no** axioms. `Legit.monotone` pulls in
`enclave_pk_registered_monotone`, `ancestor_effects_proof_monotone`,
and `ancestor_chain_monotone`. `L1a_claim_legit` and `L1b_spend_legit`
each depend only on Lean core (`propext`, `Classical.choice`,
`Quot.sound`).

## Stop points

### Spec-internal (load-bearing for the proof)

Sprint 1 (`Legit.monotone` + `L1a_claim_legit` + `L1b_spend_legit`),
TODO Step 0 (`Transition` / `Step` / `Trace` / `WellFormedTrace` /
`releases` / `deposits` / `actualReleased` / `depositedSum`), and
TODO Step 1 (`LegitExit` inductive + `LegitExit.monotone` +
`EnclaveExitValid.monotone`) are **closed**. Remaining stops, in
order, yield a complete proof of `bridge_solvency`. See `TODO.md`
for the granular work plan.

1. **Atom expansion** (`TODO.md` Step 2). Fill in the bodies of
   `addr_preimage_ok`, `nsk_ok`, `ancestor_effects_proof_ok`,
   `siloed_unique_match`, `tee_sign_exit_ok`, `tee_sign_exit_chained_ok`,
   `archive_contains_block`, `public_data_root_of`, etc., per
   FORMAL_SPEC §6 / §11. Each reduces to a Merkle-membership /
   Poseidon2-serialization / Schnorr-verify body. Discharging each
   removes its companion monotonicity axiom.

2. **L5 (cosig ⇒ `LegitExit`)** (`TODO.md` Step 3). `T_l1withdraw`
   success ⇒ `EnclaveFinalValid` ⇒ Step-1 EXIT-domain Schnorr (uses
   `grumpkin_schnorr_unforgeable` + `enclave_pk_registered_monotone`)
   ⇒ inputs `Legit` (via L1b) ⇒ `LegitExit` (via the new inductive).

3. **L6 cross-path partition** (`TODO.md` Step 4). Axiomatize the
   `FORCED_EXIT_VERIFIER.verify` public-input contract; discharge
   `recover_msg_legitimacy` and `recover_notes_legitimacy`; combine
   with `L6_cross_path_disjoint` (already proved).

4. **L7 per-user containment** (`TODO.md` Step 5). Bookkeeping over
   replay-set monotonicity + chain-distinctness from the per-path
   identifiers.

5. **§8 trace induction** (`TODO.md` Step 6). Compose into
   `bridge_solvency` by induction on `WellFormedTrace`.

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
  replay sets) plus invariance of the L2 bridge identity
  (`s'.portal.l2_bridge = s.portal.l2_bridge` — one-shot init field).
  Reflexivity and transitivity proved.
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
  Grumpkin-Schnorr-Poseidon2 unforgeability (`grumpkin_schnorr_unforgeable`),
  Secp256k1 ECDSA unforgeability (`ecdsa_unforgeable`), sha256 +
  poseidon2 collision-resistance (`sha256_collision_free`,
  `poseidon2_collision_free`), Merkle monotonicity (`merkle_monotone`).
  Standard cryptographic assumptions; the unforgeability axioms are
  bidirectional `iff` statements — the forward direction is EUF-CMA,
  the converse is signing/recovery correctness.
- **Committee uniqueness axiom** (`committee_nullifier_uniqueness`):
  the rollup state-transition function rejects duplicate nullifiers
  in tx effects (FORMAL_SPEC §2 (C1)).
- **Opaque-atom monotonicity axioms**: `enclave_pk_registered_monotone`,
  `ancestor_effects_proof_monotone`, `ancestor_chain_monotone`. Each
  states that the corresponding opaque l2-reading predicate preserves
  along `⊑`. Justified by archive prefix-monotonicity + (A4); kept
  axiomatic until each predicate body is unfolded.

## Next steps (spec-recommended order)

See `TODO.md` for the per-step plan.

1. **Expand the §6 atoms** (TODO Step 2 — `addr_preimage_ok`,
   `nsk_ok`, `ancestor_effects_proof_ok`, `tee_sign_exit_ok`,
   `tee_sign_exit_chained_ok`, `archive_contains_block`,
   `public_data_root_of`, etc.) to their Merkle / Poseidon2 /
   Schnorr bodies. As bodies land, several of the currently-axiomatic
   monotonicity claims become provable.
2. **Prove L5 (cosig ⇒ `LegitExit`)** (TODO Step 3) as bookkeeping
   over the now-usable `Legit` / `LegitExit` structure.
3. **Discharge L6 cross-path partition** (TODO Step 4) by modelling
   the `withdrawFrozenNotes` Noir-proof contract via
   `forced_exit_verifier_sound`.
4. **L7 per-user containment** (TODO Step 5).
5. **`bridge_solvency` falls out** by induction on `WellFormedTrace`
   (TODO Step 6) via the `Trace` / `releases` / `deposits` /
   `actualReleased` / `depositedSum` structure.
