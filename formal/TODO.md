# Oxide Formal Verification — Take & TODO

A candid assessment of the v0.1 Lean encoding (`Oxide/Oxide.lean`) and what
the remaining work is actually likely to buy us. Companion to `README.md`,
which catalogs *what* is proved; this file catalogs *what that means*.

---

## Honest assessment of where we are

### What the proofs cover

The shape matches FORMAL_SPEC.md (state model, transitions, lemma
decomposition, Grumpkin/ECDSA split, freeze/forced-exit branches). The
**content** is thin in two specific ways:

1. **§6 atoms are still opaque.** `addr_preimage_ok`, `nsk_ok`,
   `ancestor_effects_proof_ok`, `siloed_unique_match`, `has_log_*`,
   `ancestor_chain` — every conjunct of `EnclaveSpendValid` is a
   labelled placeholder. So `EnclaveSpendValid` has no semantic body
   yet; it is structure without substance.

2. **§5 transitions are fragments.** `withdrawL1`, `recoverNotes`,
   `recoverMsg` model only the replay-set updates of their Solidity
   counterparts. The cosig recovery (`_consumeFinalSignature`), the
   outbox-Merkle consume (`IOutbox.consume`), the proven-checkpoint
   gate (`ROLLUP.getProvenCheckpointNumber`), the frozen-path Merkle
   check against `freeze.epoch_out_hash` — none of those are in the
   Lean model.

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

The proofs are correct, but the surface area they cover is small. None
of these statements about my Lean models implies anything about the
behaviour of `TEEPortal.sol`, `signer.ts`, or `validation.nr`. The
Solidity / TypeScript / Noir code is not in scope.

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
- `enclave_pk_registered_at` — the load-bearing assumption of §12.1, the
  one the implementation does not currently enforce at the past anchor.

`#print axioms` confirms what each proven lemma sits on. The act of
producing this map already justified one finding (the v0 §12.2 gap, since
closed) — that finding came out of *attempting* the proof, not out of the
proof's content.

### Structural ceiling

Even when the proof is complete, it remains a **model-level** result.
There is no extraction linking Lean to Solidity / TypeScript / Noir, so
an implementation that diverges from the Lean model is not caught — only
an implementation that disagrees with itself is. That is a hard ceiling
of this effort. Closing it would require a substantially different
toolchain (verified compiler, source-level extraction, or proof-carrying
code) that does not exist for this stack.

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
  to line up. The S-2 binding above is one obligation that surfaced
  from this argument; further obligations may surface during the full
  partition proof. **Most likely site of additional findings.**

- **L1 by structural induction.** Once §6 atoms have bodies, you have
  to confront whether `validation.nr::validate_note` (sync-side) and
  `signer.ts::validateSpends` (TEE-side) agree predicate by predicate.
  FORMAL_SPEC §6 already flags this: *"the two are intended to be
  symmetric and any divergence is a bug worth flagging"*. We already
  know two asymmetries (S-1: sync reads at PXE head, TEE skips
  entirely; S-2: forced-exit non-inclusion roots disagree). There are
  probably others lurking around log-extraction, ancestor proofs, and
  tree-hint validation that only show up when the predicates are
  written out side-by-side.

- **Closing S-1.** Adding the operation-anchor Merkle lookup forces
  real reasoning about *which* anchor's public-data root is in scope
  (the spend's `op_anchor`, not `metadata.anchor_block_hash`), and
  catching subtle issues around late-registration vs. de-listing
  semantics under the (currently monotonic) registry.

### Unlikely to surface bugs

- §6 atom expansion is mostly transcription from `validation.nr` and
  `signer.ts` into Lean. The expansions themselves are mechanical; the
  bug-finding happens during **comparison** with the symmetric
  predicates, not during the transcription itself.
- L5 (cosig ⇒ `LegitExit`), L7 (per-user containment), §8 (bridge
  solvency from L1+L5+L6+L7+L8) are bookkeeping over a structure that
  is well-understood by the time you reach them. Sign / off-by-one
  errors could surface, but no novel discoveries.

---

## Concrete TODO list (in dependency order)

### High priority (gates further progress)

- [ ] **S-1 — operation-anchor signer registry (resolved against DESIGN, not yet against code).**

  Disposition per DESIGN.md (lines 60, 67, 158): the registry check is a
  Merkle proof of `approved_signers[poseidon2_hash([pkX, pkY])] = true`
  against `operation.anchorBlockHeader.state.partial.publicDataTree.root`
  (the operation's anchor — not the prior `metadata.anchor_block_hash`,
  not the PXE head). No new infrastructure needed; the anchor block
  header is already in hand on the TEE side.

  - [ ] `signer.ts:508` (`validateSpends`): Merkle-prove
        `approved_signers[poseidon2_hash([metadata.pubKeyX, metadata.pubKeyY])] = true`
        against the operation anchor's public-data root. Same in
        `signer.ts:732` (`signExitFinalization`), against the proven
        archive's anchor.
  - [ ] `validation.nr::validate_signer_registration`: leave at PXE head
        for sync-side (it is a recipient sanity check; the load-bearing
        check is on the TEE side at the actual spend anchor).
  - [ ] `add_approved_signer_unchecked` test escape (`main.nr:58-61`):
        delete per its in-source TODO, or treat as adversarial dev-tree
        input until removed.

- [ ] **S-2 — bind forced-exit operation anchor to freeze archive root.**

  `signForcedExitFinalization` (`signer.ts:801-805`) verifies non-
  inclusion at `operation.anchorBlockHeader.state.partial.nullifierTree.root`,
  but the cosig commits to `archiveRoot` (= `freeze.archive_root` in
  freeze recovery). DESIGN line 343-347 specifies non-inclusion against
  the **frozen archive's** nullifier tree.

  - [ ] In `signForcedExitFinalization`, assert
        `(await operation.anchorBlockHeader.hash()).equals(input.archiveRoot)`
        (or its block-hash equivalent) before signing. One line.
  - [ ] `Lean::EnclaveForcedExitValid` already encodes this binding
        (`anchor_archive_root sp.anchor = freeze.archive_root`); the
        code change makes the predicate trivially satisfiable.

- [ ] **State the missing crypto axioms in Lean.** Currently
  `verify_grumpkin_schnorr` and `verify_ecdsa` are opaque predicates
  with no axiom. Add explicit A1g / A1e statements relating sig
  validity to the existence of a secret key paired to the public key /
  address, so `Legit`'s inductive step can use them.

- [ ] **Split L1.** Today `L1_spec_e_sign_note_sound` is one big
  `sorry`. Split into:
  - [ ] `L1_spec_under_signer_registry_assumption`: takes
        `enclave_pk_registered_at` as an axiom and discharges the
        induction. Tractable now, given §6 atom bodies.
  - [ ] `L1_implementation`: discharges the assumption from the
        post-S-1 code. Falls out once S-1 lands.

  This decouples proof progress from code progress.

### Medium priority

- [ ] **Expand §6 atoms.** Mechanical transcription. The list:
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
        `da.nr` / `da_extractors.ts`).
  - [ ] `ancestor_chain`: archive-tree path from past anchor to spend
        anchor.

  As you write each, **compare** the sync-side and TEE-side bodies and
  flag any divergence as a Linear ticket.

- [ ] **Replace the placeholder `EnclaveClaimValid` membership check.**
  The current encoding uses a stand-in `merkle_in ... ⟨leaf_index⟩`
  that doesn't actually root in the L1L2 message tree. Plumb the
  real anchor's `l1ToL2MessageTree.root` through.

- [ ] **Replace `Legit s` with `Legit s'` for `s' ⊑ s`.** Today the
  transfer arm uses the current state; the spec says ancestor. To make
  this work cleanly we need a state-ordering predicate (committee-
  enforced monotonicity of `l1_to_l2_msgs`, `tx_effects`, `nullifiers`,
  `archive`) and a `Legit_monotone` lemma. Without this the inductive
  case of L1 is fragile.

### Lower priority (after L1 lands)

- [ ] **L5 (cosig ⇒ `LegitExit`).** Encode the
  `EnclaveExitValid` → `LegitExit` link, then chain through `e_sign_final`
  / `EnclaveFinalValid` to the L1 `T_l1withdraw` step.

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

- [ ] **§8 bridge solvency.** Compose L1 + L5 + L6 + L7 + L8 by
  induction on trace length.

### Nice-to-have

- [ ] **Connect Lean to the actual code via inspection harness.** Each
  §6 atom in Lean cites a file:line in `validation.nr` / `signer.ts`.
  Add a CI check that fails if the cited line ranges drift. Cheap
  guard against the Lean spec going stale.

- [ ] **Refactor `Oxide.Oxide` into multiple files** (`Oxide.State`,
  `Oxide.Crypto`, `Oxide.Validation`, `Oxide.Legit`, `Oxide.L8`,
  `Oxide.L6`, etc.) once it crosses ~1500 lines.

- [ ] **Surface the trust footprint in CI.** Run `#print axioms
  bridge_solvency` on every PR and diff against a checked-in expected
  list. Any new axiom in the trust footprint is a reviewable event.

---

## Status of FORMAL_SPEC §12 deviations

| Item | Kind | Status |
|------|------|--------|
| **S-1** PXE-head signer-registry read     | Soundness gap | Open. DESIGN says operation-anchor Merkle proof; impl reads PXE head / skips. Highest priority. |
| **S-2** Forced-exit non-inclusion mismatch | Soundness gap | Open. One-line patch in `signForcedExitFinalization`. Closes L6 binding obligation. |
| **P-1** `add_approved_signer_unchecked`    | Production-only TODO | Open. Tagged `TODO(oxide/registry): remove…` in source. Delete before mainnet. |
| **F-1** `MAX_EXITS = 1`                    | Feature gap | Open by design (POC cap). Benign for safety; lift is roadmap. |
| **F-2** No multi-token bundling            | Feature gap | Open by design (POC limitation). Per-token soundness unchanged. |
| ~~addTee owner-only~~                      | (resolved)  | DESIGN line 91 explicitly out-of-scope; covered by FORMAL_SPEC §0. |
| ~~Caller-supplied `note.randomness`~~      | (resolved)  | Implementation matches DESIGN line 199-201; uniqueness guaranteed by `compute_unique_note_hash`. |

## Recommendation

**L1 is the gravitational center.** Every other unproved lemma (L5, L7,
§8) collapses into bookkeeping once L1 lands. Splitting L1 into "spec
L1" (atoms expanded, signer-registry-at-anchor as axiom) and "code L1"
(after S-1 closes) lets proof progress proceed without waiting on a
code change, and forces the §6 atom expansion — which is where the
symmetry-bug-hunting between `validation.nr` and `signer.ts` actually
happens.

If forced to do one thing next: **expand the §6 atoms and prove "spec
L1"**. It's the highest-leverage move and unblocks everything
downstream. S-1 and S-2 are independent code changes that can land in
parallel.
