# Oxide Formal Verification — Take & TODO

A candid assessment of the v0.1 Lean encoding (`Oxide/Oxide.lean`) and what
the remaining work is actually likely to buy us. Companion to `README.md`,
which catalogs *what* is proved; this file catalogs *what that means*.

The spec (`../FORMAL_SPEC.md`) and this Lean encoding are the source of
truth. The implementation's job is to refine them. Implementation
deviations are tracked in `../FORMAL_SPEC.md` §12 and are out of scope
for the proof itself.

---

## Honest assessment of where we are

### What the proofs cover

The shape matches FORMAL_SPEC.md (state model, transitions, lemma
decomposition, Grumpkin/ECDSA split, freeze/forced-exit branches,
`StateAncestor` ⊑, the (claim)/(spend) Legit split). The **content**
is thin in two specific ways:

1. **§6 atoms are still opaque.** `addr_preimage_ok`, `nsk_ok`,
   `ancestor_effects_proof_ok`, `siloed_unique_match`, `has_log_*`,
   `tee_sign_exit_ok`, `tee_sign_exit_chained_ok`,
   `archive_contains_block`, `public_data_root_of` — every conjunct
   that bridges the spec to its Merkle / Schnorr / Poseidon2 reality
   is a labelled placeholder. So `EnclaveSpendValid` /
   `EnclaveExitValid` / `EnclaveFinalValid` have no semantic body
   yet; they are structure without substance.

2. **§5 transitions are fragments.** `withdrawL1`, `recoverNotes`,
   `recoverMsg` model only the replay-set updates of their Solidity
   counterparts. The cosig recovery, the outbox-Merkle consume, the
   proven-checkpoint gate, the frozen-path Merkle check against
   `freeze.epoch_out_hash` — none are in the Lean model.

What's encoded in Lean is the **skeleton** of the design, not the
design.

### What the proofs actually establish

| Lemma                  | What it really says                                                                                  |
|------------------------|------------------------------------------------------------------------------------------------------|
| L8a (3 theorems)       | A 4-line Lean function that writes `digest` to a `Hash → Bool` map indeed records `digest = true`.    |
| L8b (3 theorems)       | Same for `forced_exit_nullifiers_spent : Field → Bool`.                                              |
| L6a (3 theorems)       | Same for `consumed_outbox : Nat × Nat → Bool`.                                                       |
| L3                     | One application of `committee_nullifier_uniqueness`. The axiom is the lemma's content.               |
| `L6_cross_path_disjoint` | `Bool.noConfusion`: a Boolean cannot be both `true` and `false`. Zero axioms.                       |
| `StateAncestor.refl/.trans` | `⊑` is a preorder. Honest bookkeeping; no surprise.                                               |

The proofs are correct, but the surface area they cover is small.
None of these statements about my Lean models implies anything about
the behaviour of `TEEPortal.sol`, `signer.ts`, or `validation.nr`.
The Solidity / TypeScript / Noir code is not in scope.

### What the proof artifact is good for

The real product, today, is **a structured map of the trust footprint**:

- `committee_nullifier_uniqueness` (the (C1) constraint of §2 — committee
  enforces no duplicate nullifiers in tx effects). Doing real work in L3,
  and implicitly throughout.
- sha-256 / poseidon2 collision-resistance and Merkle proof soundness
  (A2 / A3 / A4). Standard cryptographic assumptions.
- A1g / A1e signature unforgeability (Grumpkin-Schnorr-Poseidon2 and
  Secp256k1 ECDSA respectively). **Currently not stated as Lean axioms** —
  `verify_grumpkin_schnorr` and `verify_ecdsa` are opaque predicates with
  no characterizing axiom. This is a real gap; see TODO below.
- `enclave_pk_registered_monotone` — monotonicity of the
  `approved_signers` projection along `⊑`. Axiomatic until the
  public-data subtree is modelled.

`#print axioms` confirms what each proven lemma sits on.

### Structural ceiling

Even when the proof is complete, it remains a **model-level** result.
There is no extraction linking Lean to Solidity / TypeScript / Noir, so
an implementation that diverges from the Lean model is not caught by the
proof — only an implementation that disagrees with itself is. That is a
hard ceiling of this effort. Closing it would require a substantially
different toolchain (verified compiler, source-level extraction, or
proof-carrying code) that does not exist for this stack.

---

## What the remaining work will plausibly reveal (ranked, highest first)

### Likely to surface real bugs

- **L6 partition** (cross-path disjointness of `T_recover_msg` ∪
  `T_recover_notes` over the post-freeze legitimate balance). Encoding
  the `withdrawFrozenNotes` Noir verifier's public-input contract —
  specifically its non-inclusion claim against the frozen archive's
  nullifier tree — and proving it disjoint from the outbox-consume
  path is exactly the inter-layer boundary where bugs hide. The
  freeze epoch boundary, the frozen-archive nullifier tree, the
  `forced_exit_nullifiers_spent` set, and `consumed_outbox` all have
  to line up. **Most likely site of additional findings.**

- **§6 atom expansion + symmetry check.** Once §6 atoms have bodies,
  you have to confront whether `validation.nr::validate_note`
  (sync-side) and `signer.ts::validateSpends` (TEE-side) agree
  predicate by predicate. FORMAL_SPEC §6 already flags this as a
  bug-hunting opportunity: *"the two are intended to be symmetric
  and any divergence is a bug worth flagging"*. Asymmetries lurking
  around log-extraction, ancestor proofs, and tree-hint validation
  only show up when the predicates are written out side-by-side in
  Lean.

### Unlikely to surface bugs

- L5 (cosig ⇒ `LegitExit`), L7 (per-user containment), §8 (bridge
  solvency from L1a + L1b + L5 + L6 + L7 + L8) are bookkeeping over a
  structure that is well-understood by the time you reach them. Sign
  / off-by-one errors could surface, but no novel discoveries.

- `Legit.monotone` is a structural induction whose cases each reduce
  to a one-liner under `⊑`. Mechanical.

---

## Concrete TODO list (in dependency order)

### High priority (gates further progress)

- [ ] **State the missing crypto axioms in Lean.** `verify_grumpkin_schnorr`
  and `verify_ecdsa` are opaque predicates with no axiom. Add explicit
  A1g / A1e statements relating sig validity to the existence of a
  secret key paired to the public key / address, so `Legit`'s
  inductive step can use them.

- [ ] **Discharge `Legit.monotone`.** Structural induction on `Legit`.
  - `claim` case: `h_msg`, `h_null` lift via `⊑`'s `l1_to_l2_msgs` and
    `nullifiers` subset clauses; the `EnclaveClaimValid` body lifts
    via the same plus `enclave_pk_registered_monotone`.
  - `spend` case: by IH on each input, `Legit s nᵢ` from `Legit s' nᵢ`
    using `s'' ⊑ s' ⊑ s` (transitivity). Nullifier-emission and
    `EnclaveSpendValid` lift componentwise.
  Mechanical once started.

- [ ] **Discharge `L1a_claim_legit`.** Constructor application.
  `spec_e_sign_claim s ci = some _ ⇒ EnclaveClaimValid s ci`. The
  caller's hypotheses (`n.amount`, stealth-tag, nullifier-bind,
  silo-bind) match `Legit.claim`'s premises; apply.

- [ ] **Discharge `L1b_spend_legit`.** Constructor application with
  `deposits = []`. Same shape as L1a but uses `Legit.spend`.

  These three are the spec-internal stop point #1 from
  `README.md`. Closing them takes the proof's `sorry` count from 4 to
  1 (just `bridge_solvency` itself, which depends on L5 / L6 / L7).

### Medium priority

- [ ] **Expand §6 atoms.** Each is a transcription from DESIGN /
  Aztec stdlib into Lean. The list:
  - [ ] `addr_preimage_ok`: address recovery from
        `(npk_m, ivpk_m, ovpk_m, tag_pk_m)` preimage matches `owner`.
  - [ ] `nsk_ok`: master nullifier secret key derives to the npk in
        the address preimage (`computeAppNullifierHidingKey`).
  - [ ] `ancestor_effects_proof_ok`: tx-effects → sponge blob hash →
        block header → archive root chain.
  - [ ] `siloed_unique_match`: exactly one
        `compute_unique_note_hash(compute_note_hash_nonce(...), siloed)`
        match in the creation tx's notes.
  - [ ] `has_log_*`: tagged-private-log extraction (DA tags from
        FORMAL_SPEC §11).
  - [ ] `ancestor_chain`: archive-tree path from past anchor to spend
        anchor.
  - [ ] `tee_sign_exit_ok`: build canonical `TeeSignedData{EXIT, …}`
        preimage, Poseidon2-serialize, `verify_grumpkin_schnorr`.
  - [ ] `tee_sign_exit_chained_ok`: same, anchored at archive_root
        instead of operation anchor (for `EnclaveFinalValid`).
  - [ ] `archive_contains_block`: Merkle membership of a block hash
        in the archive tree at a given root.
  - [ ] `public_data_root_of`: project the public-data root from a
        block-archive context.

  As you write each, **compare** with whatever the implementation is
  doing on the corresponding code path. Divergences are bugs in the
  implementation against the spec, surfaced for free.

- [ ] **Replace the placeholder `EnclaveClaimValid` membership check.**
  The current encoding uses a stand-in `merkle_in ... ⟨leaf_index⟩`
  that doesn't actually root in the L1L2 message tree. Plumb the
  real anchor's `l1ToL2MessageTree.root` through.

### Lower priority (after L1a/L1b + atom expansion land)

- [ ] **L5 (cosig ⇒ `LegitExit`).** Encode the
  `EnclaveExitValid` → `LegitExit` link, then chain through
  `EnclaveFinalValid` to the L1 `T_l1withdraw` step. Uses the new
  `enclave_pk_registered_at` atom at archive_root inside
  `EnclaveFinalValid` (DESIGN.md:244).

- [ ] **L6 partition (full).** Model the Noir verifier contract for
  `withdrawFrozenNotes`. Specifically: if `FORCED_EXIT_VERIFIER.verify`
  accepts, then for every supplied nullifier `ν`,
  `frozen_nullifiers snap ν = false`. Combined with: a successful
  `T_recover_msg` implies `frozen_nullifiers snap ν = true` for the
  corresponding source-note nullifiers (because the L2 tx that produced
  the message consumed them, and the freeze captured the post-tx state).

- [ ] **L7 (per-user containment).** Quotient on `recipient_addr` (the
  visible part of the stealth pair); show that the sum of releases to
  any single `recipient_addr` is bounded by the sum of legit exit
  chains terminating at it.

- [ ] **§8 bridge solvency.** Compose L1a + L1b + `Legit.monotone` +
  L5 + L6 + L7 + L8 by induction on trace length.

### Nice-to-have

- [ ] **Refactor `Oxide.Oxide` into multiple files** (`Oxide.State`,
  `Oxide.Crypto`, `Oxide.Validation`, `Oxide.Legit`, `Oxide.L8`,
  `Oxide.L6`, etc.) once it crosses ~1500 lines.

- [ ] **Surface the trust footprint in CI.** Run `#print axioms
  bridge_solvency` on every PR and diff against a checked-in expected
  list. Any new axiom in the trust footprint is a reviewable event.

- [ ] **Strengthen `StateAncestor` lemmas.** Add an antisymmetry-up-
  to-`l2.tx_effects` lemma if `Legit.monotone`'s induction wants it.

---

## Recommendation

**The (claim) / (spend) split + `Legit.monotone` axis is the gravitational
center.** Every other unproved lemma (L5, L7, §8) collapses into
bookkeeping once they land. The split is already set up in `Oxide.lean`
(four `sorry`s: `Legit.monotone`, `L1a_claim_legit`, `L1b_spend_legit`,
`bridge_solvency`); discharging the first three is the next sprint.
After that, §6 atom expansion is the highest-leverage transcription
work — and where comparison with the implementation will surface
asymmetries worth flagging upstream.
