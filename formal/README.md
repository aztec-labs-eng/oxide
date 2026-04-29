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
| **Step 2** `tee_sign_exit_ok` body | 📐 expanded | `verify_grumpkin_schnorr signer (poseidon2_serialize (canonicalExitTsd …)) sig`. The `canonicalExitTsd` helper builds the canonical `TeeSignedData{EXIT, …}` per FORMAL_SPEC §6 lines 273-281. |
| **Step 2** `tee_sign_exit_chained_ok` body | 📐 expanded | Existential over the per-operation fields (token, req-nulls, tee-notes, exits) that the L1 side does not see at sign-time. Schnorr verification anchored at the metadata anchor; archive-root binding lives separately in `archive_contains_block`. |
| **Step 2** `archive_contains_block` body | 📐 expanded | `∃ π, merkle_in (block_hash_as_field β) r π`. Persistence is (A4) `merkle_monotone`. |
| **Step 2** `public_data_root_of` body | 🔒 kept opaque | Projection function (no inductive body to fill in). Ships with new axiom `public_data_root_of_in_archive`: the projected anchor is in the archive at the given root. Load-bearing for L5 / Step 3. |
| **Step 3** `EnclaveFinalValid.exit_chained_preimage` | ✅ proved | Direct projection out of `tee_sign_exit_chained_ok`'s Step-2 body. **No axioms.** |
| **Step 3** `EnclaveFinalValid.ecdsa_signer_recovered` | ✅ proved | Uses `ecdsa_unforgeable` (A1e) to recover the secp256k1 secret key whose address is `ctx.signer_addr`. |
| **Step 3** `L5_assemble_legit_exit` | ✅ proved | Pure `LegitExit.exit` constructor wrapper given full witnesses at `s_op`. Reflexive ancestry for the inner state. |
| **Step 3** `L5_l1withdraw_legit_exit` (conditional) | ✅ proved | Main L5 conditional theorem: from `Step` + IH-provided witnesses, exhibit `s_op ⊑ s ∧ LegitExit s_op exit ∧` matching release projection. The IH-provided witnesses are deferred to Step 6 (see `TODO.md` for what's deferred and why standalone L5 isn't provable without trace induction). |
| **Step 4** `LegitExit.forced` constructor (ZK arm) | 📐 added | Parallel to `LegitExit.exit` for the post-freeze ZK-attested forced-exit path. State-independent premises ⇒ trivially monotone. |
| **Step 4** `forced_exit_verifier_sound` axiom | 📜 stated | Soundness contract for `FORCED_EXIT_VERIFIER.verify`. Acceptance ⇒ ∃ snap + s_pre_freeze + Legit chain + nullifier-set match + frozen-non-inclusion. **Caveat: the Noir circuit doesn't yet exist in-tree** — only the `IVerifier` interface + mock; the axiom captures the *spec* contract. |
| **Step 4** `recover_notes_legitimacy` (standalone) | ✅ proved | ZK path. Direct use of `LegitExit.forced` with the verifier-acceptance hypothesis from `Step.recover_notes`. Synthesizes an artificial `ExitMsg`. **`propext` only.** |
| **Step 4** `recover_msg_legitimacy` (conditional) | ✅ proved | EXIT-Schnorr path, anchored at `s_pre_freeze`. Mirrors `L5_l1withdraw_legit_exit` and uses `L5_assemble_legit_exit`. **`propext` only.** |
| **Step 4** `L6_partition_disjoint_inputs` / `L6_partition` | ✅ proved | Per-pair disjointness: a recover_msg source and a recover_notes source have distinct nullifiers. Composes `L6_cross_path_disjoint` with the verifier's frozen-non-inclusion clause. **No axioms.** |
| **Step 5** `actualReleasedTo τ a` per-user release-sum projection | 📐 added | Filter releases by recipient + foldl-sum. Used by §8's per-user accounting. |
| **Step 5** `L7_per_user_release_sum_eq` | ✅ proved | Per-user release sum = per-user mapped sum under any matching φ. **`propext` only** (from `List.mem_filter`). |
| **Step 5** `L7_total_release_sum_eq` | ✅ proved | Unfiltered corollary, used by §8's headline `actualReleased ≤ depositedSum`. **No axioms.** |
| **§8** `bridge_solvency` | ⚠️ `sorry` | Reduces to trace-induction bookkeeping (L1a + L1b + `Legit.monotone` + `LegitExit.monotone` + Step 0 trace model + Step 1 `LegitExit` + Step 2 EXIT-cosig atom bodies + Step 3 conditional L5 lemmas + Step 4 L6 lemmas + Step 5 L7 list-arithmetic are all in hand; Step 6 of `TODO.md` is the remaining work). |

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
`releases` / `deposits` / `actualReleased` / `depositedSum`), TODO
Step 1 (`LegitExit` inductive + `LegitExit.monotone` +
`EnclaveExitValid.monotone`), TODO Step 2 (the four EXIT-cosig atoms
`tee_sign_exit_ok` / `tee_sign_exit_chained_ok` /
`archive_contains_block` / `public_data_root_of`), TODO Step 3 (L5
cosig ⇒ `LegitExit` as a conditional lemma over trace-IH-supplied
witnesses), TODO Step 4 (L6 axiomatized + per-step recovery
legitimacy lemmas + cross-path disjointness), and TODO Step 5 (L7
per-user containment as list-arithmetic bookkeeping under matching
φ) are **closed**. Remaining stop yields a complete proof of
`bridge_solvency`. See `TODO.md` for the granular work plan.

1. **§8 trace induction** (`TODO.md` Step 6). Compose into
   `bridge_solvency` by induction on `WellFormedTrace`. Step 6 also
   discharges Steps 3, 4, and 5's deferred witnesses by IH:
   * Operation-context recovery from `oxideTeeRequiredNullifiers` /
     `oxideTeeNotes` private logs (Step 3 deferral);
   * Recursive input legitimacy (Step 3 / Step 4 deferral);
   * Canonical-hash binding from the L1 outbox + L2 contract (Step 3
     deferral);
   * Frozen-archive nullifier-set membership for the recover_msg side
     (Step 4 deferral — needed to apply `L6_partition_disjoint_inputs`);
   * Unpacking the `forced_exit_verifier_sound` existential to recover
     the input notes Legit at `s_pre_freeze` (Step 4 deferral —
     promotes the axiom from "stated but unused" to load-bearing);
   * Trace-level identifier-distinctness (L8a/L8b/L6a per-step
     monotonicity → global pairwise distinctness — Step 5 deferral)
     to ensure the φ injection is actually injective.

4. **Optional: remaining §6 atoms** — expanding `addr_preimage_ok`,
   `nsk_ok`, `ancestor_effects_proof_ok`, `siloed_unique_match`,
   `has_log_*`, `ancestor_chain`, `enclave_pk_registered_at` would
   drop the three remaining monotonicity axioms
   (`enclave_pk_registered_monotone`, `ancestor_effects_proof_monotone`,
   `ancestor_chain_monotone`). Not load-bearing for the §8 induction
   itself — kept as `opaque` until the L1a/L1b substantive content
   is exercised end-to-end.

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
- **Archive-projection axiom**: `public_data_root_of_in_archive`
  states that the public-data anchor block (`public_data_root_of r`)
  is itself a leaf of the archive tree at root `r`. Justified by
  construction in the impl (the projection picks the most recent
  block at archive position `r`); kept axiomatic until the
  archive-tree structure is modelled. Load-bearing for L5 (Step 3).
- **Noir forced-exit verifier soundness axiom**:
  `forced_exit_verifier_sound` states the public-input contract for
  `FORCED_EXIT_VERIFIER.verify`: acceptance ⇒ ∃ frozen snap +
  `s_pre_freeze` + `Legit s_pre_freeze` chain whose siloed nullifiers
  match the public-input set, sum to the claimed amount, and are
  non-included in the frozen archive. Justified by ZK-proof-system
  EUF-CMA (out of proof scope per §0). **The Noir circuit doesn't
  yet exist in-tree** — the spec's contract is what the eventual
  circuit must satisfy. *Currently unused* by Step 4's lemmas;
  load-bearing at Step 6.

## Next steps (spec-recommended order)

See `TODO.md` for the per-step plan.

1. **`bridge_solvency` falls out** by induction on `WellFormedTrace`
   (TODO Step 6) via the `Trace` / `releases` / `deposits` /
   `actualReleased` / `depositedSum` structure. Step 6 wires up Steps
   3, 4, and 5's conditional lemmas by supplying the IH-derived
   witnesses (operation context, input legitimacy, canonical-hash
   binding, frozen-archive nullifier-set membership for recover_msg
   inputs, the operation-context unpacking from
   `forced_exit_verifier_sound`'s existential, and trace-level
   identifier-distinctness). Per-user accounting goes through L7's
   `L7_per_user_release_sum_eq`; the headline numerical inequality
   uses `L7_total_release_sum_eq`.
