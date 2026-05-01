/-!
# Oxide Bridge Soundness — Lean 4 Formalization (v0.1)

This file is a Lean encoding of `../FORMAL_SPEC.md` (v0.1). FORMAL_SPEC
§8 specifies bridge solvency in **two strengths**:

1. **Numerical form (proved, headline).** For every reachable trace τ
   from initial state, `actualReleased τ ≤ depositedSum τ` — no money
   is created from nothing. This is `bridge_solvency` below; trust
   footprint is `propext` + `Quot.sound` only.
2. **Injection form (design goal, work-in-progress).** For every
   release step (`T_l1withdraw`, `T_recover_msg`, `T_recover_notes`)
   there exists an injection φ from releases to disjoint legitimate
   `LegitExit` chains, with matching amount and recipient — no money
   is *diverted*. This is the headline statement of §8; it implies the
   numerical form but is strictly stronger. The conditional lemmas
   `L5_l1withdraw_legit_exit` / `recover_msg_legitimacy` /
   `recover_notes_legitimacy` / `L6_partition_disjoint_inputs` are
   staged to compose into it; `formal/TODO.md` Milestones A–H carry
   out the composition.

The §8 liveness corollary (every depositor with unspent legitimate
notes retains an executable recovery path) is **not** proved here and
is explicitly out of scope for this file (see FORMAL_SPEC §8 / §10).

We model the system at one level shy of full bit-level fidelity:

* **Cryptographic primitives** (Grumpkin-Schnorr-Poseidon2 on the L2 side,
  Secp256k1 ECDSA on the L1 side, sha-256, poseidon2, Merkle membership)
  are *opaque oracles* with axioms about their behaviour. Soundness of
  crypto is intentionally outside the proof scope (§0 of the spec).
* **Trusted L2 state** (the committee-guaranteed slice — L1L2Msg tree,
  archive, public-data tree, dedup'd nullifier tree, tx_effects) is
  taken as ground truth with respect to its committee-enforced
  invariants.
* **Adversary**: each L2 block step lets the adversary pick an arbitrary
  `kpi` subject to (C1)–(C5) of §2; we model it through a non-deterministic
  step relation rather than a function.

## Map to FORMAL_SPEC.md (v0.1)

| Spec section | This file (search marker) |
|--------------|---------------------------|
| §0 abstract  | `-- ## §0`                |
| §1 State     | `-- ## §1`                |
| §3 Crypto    | `-- ## §3`                |
| §4 Sigs      | `-- ## §4`                |
| §5 Trans     | `-- ## §5`                |
| §6 Validate  | `-- ## §6`                |
| §7 Legit     | `-- ## §7`                |
| §8 Theorem   | `-- ## §8`                |
| §9 L1        | `-- ## §9 L1`             |
| §9 L3        | `-- ## §9 L3`             |
| §9 L6        | `-- ## §9 L6`             |
| §9 L8        | `-- ## §9 L8`             |
| §12 stop     | `-- ## §12`               |

## Status of proofs (v0.1)

| Lemma                                                                | Status |
|----------------------------------------------------------------------|--------|
| L8a — `withdrawals_spent` records on success                         | proved |
| L8a — replay rejected                                                | proved |
| L8a — no double withdraw                                             | proved |
| L8b — `forced_exit_nullifiers_spent` records on success              | proved |
| L8b — replay rejected                                                | proved |
| L8b — no double forced-exit (per nullifier)                          | proved |
| L3 — `req_nulls` cross-tx replay (modulo committee uniqueness axiom) | proved |
| L6a — `consumed_outbox` records on success                           | proved |
| L6a — outbox-leaf replay rejected                                    | proved |
| L6a — no double recover-msg consumption                              | proved |
| L6 — recover_msg / recover_notes cross-path Boolean exclusivity       | proved (`L6_cross_path_disjoint`) |
| L6 — recover_msg / recover_notes per-input disjointness               | proved (`L6_partition_disjoint_inputs`, conditional on frozen-archive nullifier-tree binding from trace IH) |
| L1a — `e_sign_claim ⇒ Legit (claim arm)`                             | proved (sprint-1) |
| L1b — `e_sign_note ⇒ Legit (spend arm)`                              | proved (sprint-1, with `deposits = []`) |
| `Legit.monotone` along `⊑`                                           | proved (sprint-1) |
| Step 0 — `Transition` / `Step` / `Trace` / `WellFormedTrace`         | concretized (TODO Step 0) |
| Step 0 — `releases` / `deposits` / `actualReleased` / `depositedSum` | concretized (TODO Step 0) |
| Step 1 — `LegitExit` inductive (one `exit` constructor)              | concretized (TODO Step 1) |
| Step 1 — `EnclaveExitValid.monotone`                                 | proved (TODO Step 1) |
| Step 1 — `LegitExit.monotone` along `⊑`                              | proved (TODO Step 1) |
| Step 2 — `tee_sign_exit_ok` body (Schnorr over `canonicalExitTsd`)   | expanded (TODO Step 2) |
| Step 2 — `tee_sign_exit_chained_ok` body (existential preimage)      | expanded (TODO Step 2) |
| Step 2 — `archive_contains_block` body (Merkle membership)           | expanded (TODO Step 2) |
| Step 2 — `public_data_root_of` body                                  | kept opaque (projection); axiom `..._in_archive` added |
| Step 3 — `EnclaveFinalValid.exit_chained_preimage`                   | proved (TODO Step 3, no axioms) |
| Step 3 — `EnclaveFinalValid.ecdsa_signer_recovered`                  | proved (TODO Step 3, uses `ecdsa_unforgeable`) |
| Step 3 — `L5_assemble_legit_exit`                                    | proved (TODO Step 3) |
| Step 3 — `L5_l1withdraw_legit_exit` (conditional on trace-IH)        | proved (TODO Step 3) |
| Step 4 — `LegitExit.forced` constructor (ZK arm)                     | concretized (TODO Step 4) |
| Step 4 — `forced_exit_verifier_sound` axiom                          | stated (TODO Step 4; load-bearing for Step 6) |
| Step 4 — `recover_notes_legitimacy` (standalone, ZK path)            | proved (TODO Step 4) |
| Step 4 — `recover_msg_legitimacy` (conditional, mirrors L5)          | proved (TODO Step 4) |
| Step 4 — `L6_partition_disjoint_inputs` / `L6_partition`             | proved (TODO Step 4) |
| Step 5 — `actualReleasedTo` per-user release-sum projection           | concretized (TODO Step 5) |
| Step 5 — `L7_per_user_release_sum_eq` (under matching φ)              | proved (TODO Step 5) |
| Step 5 — `L7_total_release_sum_eq` (corollary)                        | proved (TODO Step 5) |
| Step 6 — `releaseAmountOf` / `depositAmountOf` projections            | concretized (TODO Step 6) |
| Step 6 — `actualReleased_snoc` / `depositedSum_snoc` (snoc bookkeeping) | proved (TODO Step 6) |
| Step 6 — `solvency_invariant` (per-step locked-conservation)          | proved (TODO Step 6) |
| §8 bridge solvency (numerical-corollary form)                         | proved (TODO Step 6, only `propext` / `Quot.sound`) |
| Milestone A — `TxEffects` exposes `tee_*` private logs                | done (`has_log_*` are now `def` projections, no longer opaque) |
| Milestone B — `EnclaveFinalValid.burn_tx_witness` (chained cosig ⇒ TxHash with matching DA logs) | done (one new Skolem axiom `chained_cosig_burn_tx_witness`; spec gap flagged for G — `tee_required_nullifiers ⊆ nullifiers`) |
| Milestone C — `EnclaveFinalValid.operation_context` (chained cosig ⇒ ∃ op, TxHash with matching projections) | done (one new Skolem axiom `op_context_from_cosig`; ambiguity discussed in section comment — partition-shift / nullifier-collision both benign for Milestone H) |
| Milestone D — `LegitTrace` per-trace note-legitimacy invariant + `Step.ancestry` / `Step.tx_effects_preserved` / `NoteLegitInvariant.transport` / `LegitTrace.snoc_transport` | done (**no new axioms**; the spend-arm legitimacy gap is exposed structurally by `LegitTrace.snoc`'s explicit premise, leaving block-by-block TEE discipline as a visible obligation rather than a buried axiom) |
| Milestone E — canonical-exit-hash binding: `getWithdrawContentHash` def, `canonical_exit_hash_eq_getWithdrawContentHash` axiom, `Step.l1withdraw` + `Step.recover_msg` carry `exit.message_hash = canonical_exit_hash exit.recipient exit.amount` premise, helpers `Step.l1withdraw_canonical_hash` / `Step.recover_msg_canonical_hash`, L5 + recover_msg_legitimacy now derive `h_canonical` internally (no longer free input) | done (one new axiom for impl-spec correspondence; `h_canonical` discharged structurally for L5 / recover_msg via the Step premise; recipient binding gap closed under sha256 collision-freeness) |
| Milestone F — frozen-archive nullifier-tree binding: `required_nullifier_frozen_at_anchor` axiom + `Step.recover_msg_required_nullifiers_frozen` helper composing Milestone B + Milestone F + Step.recover_msg's archive premise | done (one new Skolem axiom bundling archive-containment ⇒ frozen-tree-membership; cross-path overlap adversarial check closed for Milestone H once paired with `forced_exit_verifier_sound` clause (iv); spec gap on `tee_required_nullifiers ⊆ tx.nullifiers` discharged at Milestone G) |
| Milestone G — pairwise φ-image distinctness: 5 new axioms (`required_nullifiers_in_nullifiers`, `frozen_nullifiers_archive_root_unique`, `tee_exit_message_hashes_max_one` (G1 fix), `outbox_slot_unique` (G2 fix), `enclave_final_canonical_tx_hash`, `tx_effects_monotone_along_ancestor`) + `OutboxMembership` opaque predicate (G2 fix) + `Step.l1withdraw` / `Step.recover_msg` outbox-membership premise (G2 fix) + `Step.freeze` archive-extension premise (G3 fix) + `consumed_outbox` monotonicity in `StateAncestor` + foundational lemmas (`shared_required_nullifier_same_tx`, `Step.recover_notes_input_witness`, `enclave_final_exit_msg_singleton`, `same_burn_tx_same_exit_message_hash`, `Step.l1withdraw_outbox_membership`, `Step.recover_msg_outbox_membership`) + cross-path `recover_msg_recover_notes_inputs_disjoint` | done ✅ (all three spec gaps G1 / G2 / G3 closed per `formal/TODO.md` Milestone G's decisions; spec layer now admits the headline pairwise-disjointness theorem) |
| Milestone H — bridge solvency injection (pairwise distinctness): all five step-pair input-disjointness lemmas proved + 2 bridges (archive ↔ Merkle, freeze monotonicity) + trace infrastructure (`Trace.preStateAt`, `WellFormedTrace.preStateAt_ancestry`, `WellFormedTrace.step_at`, `Step.transition_eq_freeze_of_freeze_change`, `WellFormedTrace.freeze_origin`, `inputNullifiersOfStep`); three trace-level pair-case theorems + **headline `releases_pairwise_disjoint_inputs`** dispatching on `i ≠ j` (both directions) and on the 9 transition-kind pairs at positions i, j (with non-release transitions discharged via empty input-nullifier sets, impossible directions discharged via freeze monotonicity contradictions, and valid release-pair cases delegated to the appropriate sub-theorem) | done ✅ — headline theorem closes the §8 injection's pairwise-disjointness obligation; `bridge_solvency` trust footprint unchanged at `propext + Quot.sound` |

## Stop points

**Spec-internal** (load-bearing for the proof, not for the impl):

  1. `enclave_pk_registered_at` is opaque. Discharging it requires the
     concrete Merkle-proof body for `approved_signers[pk_hash]` against
     `BlockHeader.state.partial.publicDataTree.root` of the operation
     anchor. Mechanical once we model the public-data subtree. Until
     then, `enclave_pk_registered_monotone` is axiomatic.
  2. `tee_sign_exit_ok` and `tee_sign_exit_chained_ok` ✅ expanded
     (TODO Step 2): bodies are `verify_grumpkin_schnorr` over the
     `canonicalExitTsd` preimage (and the existential lift for the
     chained form). `archive_contains_block` ✅ expanded to a
     Merkle-membership existential.
  3. `ancestor_effects_proof_ok` opaque-body. Discharging removes its
     companion `ancestor_effects_proof_monotone` axiom.
     **`ancestor_chain` ✅ expanded**: now a `def` over
     "co-membership in some proven archive root" (`∃ r, proven_archive
     r ∧ merkle_in anc₁ r π₁ ∧ merkle_in anc₂ r π₂`). Companion
     `ancestor_chain_monotone` is now a **theorem** (not an axiom),
     proved from `StateAncestor`'s `proven_archive` subset conjunct
     plus the `l2`-independence of Merkle membership. One §6
     monotonicity axiom dropped from the trust budget.
  4. `public_data_root_of` kept opaque (projection function). Step 2
     added the `public_data_root_of_in_archive` axiom — the projected
     anchor block is in the archive at the given root. Discharging it
     requires a structural model of the archive tree.
  5. **L5 ✅ wired up** (TODO Step 3): the conditional theorem
     `L5_l1withdraw_legit_exit` is provable from the trace-IH-provided
     witnesses; standalone "`Step` ⇒ `∃ LegitExit`" is not provable
     without recovering the operation's input notes from L2 state.
     **Milestone A ✅ partial unblock**: the burn tx's
     `oxideTeeRequiredNullifiers` / `oxideTeeNotes` / `oxideTeeMetadata`
     / `oxideTeeExitMessageHashes` private logs are now exposed as
     `TxEffects` fields (`tee_required_nullifiers`, `tee_notes`,
     `tee_metadata`, `tee_exit_message_hashes`); `has_log_*` are
     state-independent `def`s over those fields.
     **Milestone B ✅ further unblock**: the chained Schnorr cosig
     embedded in `EnclaveFinalValid` is now Skolemized to a concrete
     `TxHash` whose `tx_effects` carry the matching `tee_*` DA logs
     (`EnclaveFinalValid.burn_tx_witness` + the
     `chained_cosig_burn_tx_witness` axiom). The axiom bundles A1g +
     A2 + committee correctness + TEE discipline, and is dischargeable
     by structural archive expansion (3-5 days, deferred per
     `formal/TODO.md`'s Skolem-vs-structural decision).
     **Milestone C ✅ further unblock**: from a verified
     `tee_sign_exit_ok` cosig, the Skolem axiom `op_context_from_cosig`
     produces an `OperationContext` whose structural projections
     (`signer`, `anchor`, `req_nulls = inputs ++ deposits` projection,
     `tee_notes = silo` projection, `exits.message_hash` projection)
     match the cosig's preimage. Composed with B, this lands as
     `EnclaveFinalValid.operation_context` — a single existential
     naming both burn `TxHash` and op context with all four DA logs
     aligned to the op's projections.
     **Milestone D ✅ further unblock** (no new axioms): per-state
     `NoteLegitInvariant` plus the parallel `LegitTrace` inductive
     thread the created-note legitimacy claim through every block.
     `Step.ancestry` + `Step.tx_effects_preserved` +
     `NoteLegitInvariant.transport` discharge the snoc premise
     automatically for the six non-`T_l2_block` step kinds; the
     `T_l2_block` premise stays explicit, making the TEE-discipline
     assumption visible at every block (the "spend-arm legitimacy
     gap" adversarial concern). `LegitTrace.snoc_transport` is the
     builder helper for non-block steps.
     **Milestone E ✅ further unblock** (one new axiom for
     impl-spec correspondence): the canonical-exit-hash binding
     `exit.message_hash = canonical_exit_hash exit.recipient
     exit.amount` is now a premise of `Step.l1withdraw` and
     `Step.recover_msg` (mirroring the L1 portal's
     `getWithdrawContentHash`-recompute check). Helpers
     `Step.l1withdraw_canonical_hash` / `Step.recover_msg_canonical_hash`
     extract this premise. `L5_l1withdraw_legit_exit` and
     `recover_msg_legitimacy` no longer take `h_canonical` as a
     free input — it is discharged structurally from the Step.
     `getWithdrawContentHash` and the
     `canonical_exit_hash_eq_getWithdrawContentHash` axiom document
     the impl-spec correspondence and close the recipient binding
     gap under sha256 collision-freeness.
     **Milestone F ✅ further unblock** (one new Skolem axiom
     bundling archive-containment ⇒ frozen-tree-membership): the
     `required_nullifier_frozen_at_anchor` axiom asserts that any
     burn tx anchored in the frozen archive has its
     `tee_required_nullifiers` in the frozen-archive nullifier
     tree (`frozen_nullifiers snap ν = true`). The
     `Step.recover_msg_required_nullifiers_frozen` helper composes
     Milestone B's burn-tx witness + `Step.recover_msg`'s
     `ctx.archive_root = snap.archive_root` premise + this axiom
     to deliver, from any `Step.recover_msg`, a complete
     existential package (snap + burn tx + cosig witnesses + all
     `req_nulls` frozen). This is the load-bearing input for
     `L6_partition_disjoint_inputs`'s recover_msg side; pairing
     with `forced_exit_verifier_sound` clause (iv) closes the
     cross-path-overlap adversarial concern for Milestone H.
     **Milestone G ✅ partial unblock** (two new Skolem axioms,
     three spec gaps surfaced): the `required_nullifiers_in_nullifiers`
     axiom discharges the Milestone B / F flagged gap
     (`tee_required_nullifiers ⊆ tx.nullifiers`); paired with
     `committee_nullifier_uniqueness` (C1), the
     `shared_required_nullifier_same_tx` lemma derives "shared
     input nullifier ⇒ shared burn tx." The
     `frozen_nullifiers_archive_root_unique` axiom equates two
     `FrozenSnap`s' frozen-tree predicates by archive-root
     coincidence (a structural fact: the L2 nullifier tree at a
     given archive head is functionally determined by the head).
     `Step.recover_notes_input_witness` packages
     `forced_exit_verifier_sound`'s output as a Step-keyed helper.
     `recover_msg_recover_notes_inputs_disjoint` closes the
     cross-path `T_recover_msg` vs. `T_recover_notes` disjointness
     using Milestone F + `forced_exit_verifier_sound` clause (iv) +
     `frozen_nullifiers_archive_root_unique`. **Three spec gaps
     surfaced** (each is a Milestone-G-style stop-and-flag — G blocks
     the headline injection theorem until they close):

       * **Gap G1 — Multi-exit burn txs (MAX_EXITS > 1)**: spec
         admits `tee_exit_message_hashes` of arbitrary length;
         impl restricts to `MAX_EXITS = 1` (FORMAL_SPEC §12.5).
         Multi-exit burns admit shared-input pairs across
         distinct release events. Fix: restrict spec to length ≤
         1, matching impl.
       * **Gap G2 — Same burn tx, different `archive_root`**:
         spec admits two `T_l1withdraw` from same burn tx at
         distinct proven `archive_root`s. Impl's L1 outbox
         membership check (`outbox.consume(epoch, leafIdx,
         message)`) prevents this in practice; spec doesn't
         model the check. Fix: add an outbox-membership premise
         to `Step.l1withdraw` / `Step.recover_msg`.
       * **Gap G3 — `Step.freeze` doesn't capture current
         archive**: the `snap : FrozenSnap` argument to
         `Step.freeze` is unconstrained, so an adversarial trace
         can call `T_freeze` with an `archive_root` that
         predates prior burn txs. Pre-freeze vs. post-freeze
         cross-path disjointness depends on the freeze snapshot
         capturing all prior burns. Fix: add a premise binding
         `snap.archive_root` to the current proven-archive head.
  6. **L6 ✅ wired up** (TODO Step 4): `LegitExit.forced` constructor
     for the ZK-attested arm; `forced_exit_verifier_sound` axiom for
     the Noir-verifier soundness contract; `recover_notes_legitimacy`
     (standalone, ZK path) and `recover_msg_legitimacy` (conditional,
     mirrors L5) producing per-step LegitExit chains;
     `L6_partition_disjoint_inputs` for cross-path disjointness. The
     full §8 partition statement (an injection from post-freeze
     releases to disjoint LegitExit chains) is composed at Step 6.
     Caveat: the Noir circuit defining `FORCED_EXIT_VERIFIER` does
     NOT yet exist in-tree — only an `IVerifier` interface + mock.
     The `forced_exit_verifier_sound` axiom captures the *spec*
     contract that the eventual circuit must satisfy. The impl's
     `signForcedExitFinalization` (signer.ts:801-805) currently
     checks non-inclusion at the operation anchor rather than the
     frozen archive (FORMAL_SPEC §12 S-2; spec is the source of
     truth, impl must catch up).
  7. **§8 bridge_solvency ✅ closed** (TODO Step 6, numerical-
     corollary form): trace induction on `WellFormedTrace` via the
     per-step locked-conservation invariant
        `actualReleased τ + last.locked = depositedSum τ + initial.locked`
     proved as `solvency_invariant`. The corollary `bridge_solvency`
     concludes `actualReleased τ ≤ depositedSum τ` under the
     "from initial state" hypothesis `initial.locked = 0` (per
     FORMAL_SPEC §8's "trace τ from initial state"). Trust footprint:
     `propext` + `Quot.sound` only — no crypto / committee / verifier
     axioms exercised. The injection form (∃ φ : releases → disjoint
     LegitExit chains) is a strictly stronger structural witness; its
     proof would chain L5 / L6 / L7 through the trace induction plus
     additional model expansion (operation-context recovery from
     burn-tx private logs), and is out of scope for the
     numerical-corollary milestone.

  8. **L7 ✅ wired up** (TODO Step 5): per-user containment as the
     pure list-arithmetic bookkeeping it is. Provides
     `actualReleasedTo τ a` (per-user release sum projection),
     `L7_per_user_release_sum_eq` (per-user release sum = per-user
     mapped sum, under any matching φ), and `L7_total_release_sum_eq`
     (unfiltered corollary used by §8's headline numerical
     inequality). The "≤ chain sum" form of L7 reduces to a triviality
     once Step 6's trace induction supplies the φ injection and
     `Legit` chain semantics; no enumeration of "all chains in τ" is
     required. Trace-level identifier-distinctness (two distinct
     successful releases use distinct replay-set identifiers) is
     deferred to Step 6 — it requires trace induction to thread the
     per-step monotonicity (L8a/L8b/L6a) into a global pairwise-
     distinctness statement.

**Implementation-side** (from FORMAL_SPEC §12; informational here, not
load-bearing for the spec): S-1 (signer-registry read at PXE head
instead of operation anchor), S-2 (forced-exit non-inclusion bound to
operation anchor instead of frozen archive), S-3 (`FORCED_EXIT_VERIFIER`
is a mock; the in-spec Noir circuit doesn't exist in-tree — captured by
the `forced_exit_verifier_sound` axiom), P-1
(`add_approved_signer_unchecked`). The spec is the source of truth; the
implementation diverges and must catch up. The §8 numerical-form proof
is unconditional; the §8 injection form (when proved) and the §8
liveness corollary will both be **conditional** on these closures (per
FORMAL_SPEC §8 / §0).
-/

namespace Oxide

open Classical

------------------------------------------------------------------------------
-- ## §0 Abstract types
--
-- We model each abstract type as a single-`Nat` wrapper. This gives every
-- arrow into / out of the type an `Inhabited` witness (Lean 4 requires
-- one for `opaque` declarations) without leaking numeric structure into
-- proofs: every predicate / function over these types is itself `opaque`.
------------------------------------------------------------------------------

structure Bytes where val : Nat
deriving Inhabited

structure Hash where val : Nat
deriving Inhabited, DecidableEq

structure Field where val : Nat
deriving Inhabited, DecidableEq

structure EthAddr where val : Nat
deriving Inhabited, DecidableEq

structure MRoot where val : Nat
deriving Inhabited, DecidableEq

structure MPath where val : Nat
deriving Inhabited

structure BlockHash where val : Nat
deriving Inhabited, DecidableEq

structure AztecAddr where val : Nat
deriving Inhabited, DecidableEq

structure TxHash where val : Nat
deriving Inhabited, DecidableEq

structure Nullifier where val : Nat
deriving Inhabited, DecidableEq

/-- Grumpkin-Poseidon2 Schnorr signature: 4×Field split of `(s, e)`. -/
structure GrumpkinSig where
  s_lo : Field
  s_hi : Field
  e_lo : Field
  e_hi : Field
deriving Inhabited

/-- Secp256k1 ECDSA signature `(r ‖ s ‖ v)`. -/
structure EcdsaSig where
  r : Hash
  s : Hash
  v : Nat
deriving Inhabited

------------------------------------------------------------------------------
-- ## §3 Cryptographic oracles (opaque, with axioms A1g/A1e/A2/A3/A4)
------------------------------------------------------------------------------

/-- Sha-256, byte-domain. -/
opaque hash_sha256 : Bytes → Hash

/-- Poseidon2 over a list of `Field` elements (the L2-side TEE preimage
    domain). -/
opaque hash_poseidon2 : List Field → Field

/-- (A1g) Grumpkin-Schnorr-Poseidon2 verification: holds iff the message
    list was signed by the secret key matching the `(x, y)` Grumpkin
    pubkey. Source:
    `noir-projects/asserted_token_contract/src/schnorr.nr:57-95`. -/
opaque verify_grumpkin_schnorr : (Field × Field) → List Field → GrumpkinSig → Prop

/-- (A1e) Secp256k1 ECDSA verification (ecrecover-style): holds iff
    `addr` was the address derived from the secret key that signed
    `digest`. Source: `TEEPortal.sol::_consumeFinalSignature`. -/
opaque verify_ecdsa : EthAddr → Hash → EcdsaSig → Prop

/-- Merkle membership predicate. (A3) iff the leaf is in the tree. -/
opaque merkle_in : Field → MRoot → MPath → Prop

/-- (A2) sha256 collision resistance. -/
axiom sha256_collision_free :
  ∀ {b₁ b₂ : Bytes}, hash_sha256 b₁ = hash_sha256 b₂ → b₁ = b₂

/-- (A2) poseidon2 collision resistance. -/
axiom poseidon2_collision_free :
  ∀ {fs₁ fs₂ : List Field}, hash_poseidon2 fs₁ = hash_poseidon2 fs₂ → fs₁ = fs₂

/-- (A4) Once a Merkle proof exists, it persists across archive growth.
    Justified at the Aztec layer: archive roots are append-only at proven
    epoch boundaries. We record the time-monotonicity claim trivially —
    we don't model the time index explicitly. -/
axiom merkle_monotone :
  ∀ h r π, merkle_in h r π → merkle_in h r π

/-- A Grumpkin scalar (i.e. a Grumpkin-curve secret key). Modelled as a
    single-`Nat` wrapper to admit a default witness; no numeric structure
    is exposed to proofs. -/
structure GrumpkinScalar where val : Nat
deriving Inhabited

/-- A secp256k1 scalar (i.e. an ECDSA secret key). Same modelling
    convention as `GrumpkinScalar`. -/
structure Secp256k1Scalar where val : Nat
deriving Inhabited

/-- Pubkey derivation for Grumpkin: `sk ↦ (x, y)`. Opaque. -/
opaque derive_grumpkin : GrumpkinScalar → (Field × Field)

/-- Schnorr-Poseidon2 signing: the canonical-message-list signing function
    that pairs with `verify_grumpkin_schnorr` under (A1g). Opaque. -/
opaque schnorr_sign_p2 : GrumpkinScalar → List Field → GrumpkinSig

/-- Address derivation for secp256k1: `sk ↦ addr_from(derive_secp(sk))`,
    collapsed to a single function returning the L1 address. Opaque. -/
opaque derive_secp : Secp256k1Scalar → EthAddr

/-- secp256k1 `ecrecover`: `(digest, sig) ↦ recovered_addr`. Opaque. -/
opaque ecrecover : Hash → EcdsaSig → EthAddr

/-- (A1g) Grumpkin-Schnorr-Poseidon2 unforgeability + correctness.
    `verify_grumpkin_schnorr (x,y) m σ` holds iff there exists a secret
    key `sk` whose Grumpkin-derived pubkey is `(x,y)` and whose
    Poseidon2-Schnorr signature on `m` is exactly `σ`. The forward
    direction (`→`) is the EUF-CMA assumption; the converse (`←`) is
    signing correctness. Source: FORMAL_SPEC.md §3 (A1g). -/
axiom grumpkin_schnorr_unforgeable :
  ∀ (pk : Field × Field) (m : List Field) (σ : GrumpkinSig),
    verify_grumpkin_schnorr pk m σ ↔
      ∃ sk : GrumpkinScalar, derive_grumpkin sk = pk ∧ schnorr_sign_p2 sk m = σ

/-- (A1e) Secp256k1 ECDSA unforgeability + correctness.
    `verify_ecdsa addr h σ` holds iff `ecrecover h σ` returns `addr` and
    that `addr` is the secp256k1-derived address of some secret key. The
    forward direction is EUF-CMA; the converse is the standard
    ecrecover-correctness contract. Source: FORMAL_SPEC.md §3 (A1e). -/
axiom ecdsa_unforgeable :
  ∀ (addr : EthAddr) (h : Hash) (σ : EcdsaSig),
    verify_ecdsa addr h σ ↔
      ∃ sk : Secp256k1Scalar, ecrecover h σ = addr ∧ derive_secp sk = addr

------------------------------------------------------------------------------
-- ## §4 Cryptographic objects
------------------------------------------------------------------------------

/-- Domain tag of `TeeSignedData`. The implementation collapses NOTE/EXIT
    into one parametric Grumpkin-Schnorr preimage. -/
inductive TeeDomain where
  | NOTE : TeeDomain
  | EXIT : TeeDomain
deriving DecidableEq, Inhabited

/-- The L2-side preimage signed via Grumpkin-Schnorr-Poseidon2.
    Mirrors `TeeSignedData.toFields()` at
    `yarn-project/end-to-end-oxide/src/tee/types.ts:64-86`. -/
structure TeeSignedData where
  domain : TeeDomain
  anchor_block_hash : BlockHash
  token_address : AztecAddr
  signed_commitment : Field
  required_nullifiers : List Nullifier   -- impl: `[Field; 10]`, zero-padded
  tee_notes : List Field                 -- impl: `[Field; 10]`
  exit_message_hashes : List Field       -- impl: `[Field; 1]` (MAX_EXITS = 1, §12.5)
deriving Inhabited

/-- Flatten a `TeeSignedData` to the field list consumed by Poseidon2. -/
opaque poseidon2_serialize : TeeSignedData → List Field

/-- `WithdrawalDigest = sha256(txHash ‖ exitMessageHash)`.
    Source: `signer.ts:752-755`. -/
opaque withdrawal_digest : TxHash → Hash → Hash

/-- `ExitFinalDigest = sha256(0x02 ‖ archiveRoot ‖ withdrawalDigest ‖ messageHash)`.
    Source: `yarn-project/end-to-end-oxide/src/tee/oxide/digest.ts:46-57`. -/
opaque exit_final_digest : MRoot → Hash → Hash → Hash

/-- `ForcedExitDigest = sha256(0x03 ‖ archiveRoot ‖ amount ‖ recipient ‖ ν₀..ν_n)`.
    Source: `digest.ts:59-65`. -/
opaque forced_exit_digest : MRoot → Nat → EthAddr → List Nullifier → Hash

/-- The canonical L2→L1 exit-message hash. Defined by the L1 portal
    as `sha256(abi("withdraw(address,uint256)", recipient, amount))`
    (see `getWithdrawContentHash` / `computeL2ToL1MessageHash` in
    FORMAL_SPEC §11). The Schnorr cosig binds `signedCommitment =
    exit.message_hash`; the recipient/amount preimage binding goes
    through this hash plus sha256 collision-resistance (A2).
    Body opaque. -/
opaque canonical_exit_hash : EthAddr → Nat → Hash

/-- (Milestone E) The L1 portal's content-hash function for L2→L1
    exit messages. Mirrors the implementation's `getWithdrawContentHash`
    in `l1-contracts/src/oxide/TEEPortal.sol`, which evaluates
    `sha256_to_field(abi.encode("withdraw(address,uint256)", recipient,
    amount))`. The L1 portal computes this from the
    `(recipient, amount)` call args at `T_l1withdraw` /
    `T_recover_msg` time, then verifies outbox membership of the
    result and binds it into `ExitFinalDigest` for the cosig check.
    Body opaque (mirrors the impl: a fixed deterministic byte
    encoding plus sha256). -/
opaque getWithdrawContentHash : EthAddr → Nat → Hash

/-- (Milestone E) The spec-level `canonical_exit_hash` is the same
    function as the impl-level `getWithdrawContentHash`. Both
    evaluate `sha256_to_field(abi.encode("withdraw(address,uint256)",
    recipient, amount))` byte-for-byte:

      * `canonical_exit_hash` is the spec-side name used by §6
        `EnclaveExitValid`'s `canonicalExitTsd` and `LegitExit.exit`'s
        `h_canonical` premise.
      * `getWithdrawContentHash` is the impl-side name in
        `TEEPortal.sol::withdraw` and the L2 contract's `withdraw`
        flow.

    The axiom asserts they coincide. Combined with the
    `Step.l1withdraw` / `Step.recover_msg` premise that
    `exit.message_hash = canonical_exit_hash exit.recipient
    exit.amount` (the L1 portal's content-hash check), this
    discharges `LegitExit.exit`'s `h_canonical` constructor premise
    structurally — Milestone E's deliverable.

    *Discharging the axiom (future work):* exposing the impl bodies
    of both functions and proving their byte-level equality. The
    `abi.encode` is the same on both sides, and `sha256_to_field`
    is the same. Definitional once the bodies are unfolded.

    *Adversarial check (recipient binding gap):* the §0 trust
    footprint already includes `sha256_collision_free` (A2). With
    this axiom, two distinct `(recipient, amount)` pairs cannot
    map to the same `canonical_exit_hash` (modulo sha256 collision
    resistance). So a cosig over `exit.message_hash = h` uniquely
    identifies the `(recipient, amount)` preimage that the L1
    portal will pay out — closing the recipient binding gap that
    TODO.md flagged as the Milestone E adversarial check. -/
axiom canonical_exit_hash_eq_getWithdrawContentHash :
  ∀ (r : EthAddr) (a : Nat),
    canonical_exit_hash r a = getWithdrawContentHash r a

/-- A spendable note. The `signature` field is part of the struct
    (delivered with the note) but NOT an input to `compute_note_hash`
    (FORMAL_SPEC §11). Source:
    `noir-projects/asserted_token_contract/src/asserted_note.nr:24-35`. -/
structure AssertedNote where
  amount : Nat
  owner : AztecAddr
  randomness : Field
  signature : GrumpkinSig
deriving Inhabited

/-- An L2→L1 exit message preimage (`withdraw(address,uint256)`). -/
structure ExitMsg where
  recipient : EthAddr
  amount : Nat
  message_hash : Hash
deriving Inhabited

------------------------------------------------------------------------------
-- ## §3.5 Cryptographic coercions (byte-identity)
--
-- The implementation freely converts between `Hash` (32-byte sha256
-- output), `BlockHash` (32-byte block-header hash), `Field` (Grumpkin
-- scalar field element, modulo a 254-bit prime), and `AztecAddr`
-- (Field-encoded L2 contract address). At the Lean level we represent
-- each as a single-`Nat` wrapper; the coercions below witness the
-- byte-identity that the impl uses (`Fr.fromBuffer` / `AztecAddress.toField`
-- / etc.). Kept opaque where prime-reduction matters (Hash → Field,
-- BlockHash → Field) and definitional where the `Nat` wrapping is the
-- only difference (Field → AztecAddr).
------------------------------------------------------------------------------

/-- `Hash → Field`: reinterpret a 32-byte sha256 output as a Grumpkin
    field element by reducing modulo the field prime. Models
    `Fr.fromBuffer` in the impl. Opaque — we don't model the field
    prime explicitly. -/
opaque hash_as_field : Hash → Field

/-- `BlockHash → Field`: reinterpret a block-header hash as a Field
    element. The L2 archive tree stores block hashes as Field leaves
    under this coercion. Opaque (same modulus story as
    `hash_as_field`). -/
opaque block_hash_as_field : BlockHash → Field

/-- `Field → AztecAddr`: an L2 contract address is a Field element
    wrapped as an `AztecAddr`. Both share the same underlying `Nat`
    representation (single-`Nat` wrappers from §0), so the coercion is
    definitional. -/
def field_as_aztec_addr (f : Field) : AztecAddr := ⟨f.val⟩

------------------------------------------------------------------------------
-- ## §1 State
------------------------------------------------------------------------------

/-- L1 → L2 inbox message, content-hash-bound to `recipient_hash` and
    `amount`. -/
structure L1L2Msg where
  msg_hash : Hash
  amount : Nat
  recipient_hash : Field
  leaf_index : Nat
deriving Inhabited, DecidableEq

/-- Snapshot captured atomically by `TEEPortal.freeze()`. Once `Some`,
    `T_freeze` is irreversible and the regular `T_l1withdraw` path is
    disabled. Source: `TEEPortal.sol:301`. -/
structure FrozenSnap where
  checkpoint_number : Nat
  epoch_number : Nat
  archive_root : MRoot
  epoch_out_hash : Field
deriving Inhabited

/-- Caps state — orthogonal to safety (bounds liveness, not solvency). -/
structure CapsState where
  per_tx_limit : Nat
  global_limit : Nat
  rate_limit : Nat
deriving Inhabited

/-- Tx effects derived deterministically from `kpi` by the committee.
    Includes the four `oxideTee*` DA logs (Milestone A): they are
    *projections* of the tx's `private_logs` payload, fixed at the time
    `kpi → tx_effects` runs. The committee guarantees `private_logs`
    integrity (per §2 (C1)–(C5)), so these fields inherit that integrity.

    Per FORMAL_SPEC.md §11, the DA logs are emitted as **four separate
    private logs** by `AssertedTokenContract.publish_da` (`main.nr:189-221`)
    and extracted by `find_tagged_da_component`'s "exactly one of each
    tag" rule. We model the *post-extraction* shape: a successfully-
    extracted log is exactly one value of the typed shape below; if the
    creating tx published zero or two-or-more of any tag, the
    corresponding field is empty / `none` (the validator-side
    `find_tagged_da_component` rejects the tx, so downstream predicates
    fail safely). -/
structure TxEffects where
  block_hash : BlockHash
  /-- nullifiers emitted in this tx (uniqueness enforced by the committee). -/
  nullifiers : List Nullifier
  /-- siloed note hashes emitted in this tx. -/
  notes : List Field
  /-- L2→L1 exit message hashes emitted in this tx. -/
  l2_to_l1_msgs : List Hash
  /-- `oxideTeeRequiredNullifiers` DA log payload (`MAX_EFFECTS = 10`,
      zero-padded in the impl; we model the un-padded list). Mirrors
      `da.nr::TEE_REQUIRED_NULLIFIERS_DA_TAG` /
      `da_extractors.ts::extractRequiredNullifiers`. Empty list when no
      such log was extracted (DoS-safe — `validate_required_nullifiers`
      then trivially succeeds with an empty premise). -/
  tee_required_nullifiers : List Nullifier
  /-- `oxideTeeNotes` DA log payload — siloed note hashes the tx binds
      itself to (`MAX_EFFECTS = 10`, zero-padded). Mirrors
      `da.nr::TEE_NOTES_DA_TAG` / `da_extractors.ts::extractTeeNotes`. -/
  tee_notes : List Field
  /-- `oxideTeeMetadata` DA log payload — `(signer pkX, signer pkY,
      metadata_anchor_block_hash)`. Mirrors `da.nr::TEEMetadata` /
      `da_extractors.ts::extractMetadata`. `none` when extraction
      failed (zero or multiple metadata logs in the tx). -/
  tee_metadata : Option (Field × Field × BlockHash)
  /-- `oxideTeeExitMessageHashes` DA log payload (`MAX_EXITS = 1` today
      per §12.F-1; we model the un-padded list to be future-proof).
      Mirrors `da.nr::TEE_EXIT_MESSAGE_HASHES_DA_TAG` /
      `da_extractors.ts::extractExitMessageHashes`. -/
  tee_exit_message_hashes : List Hash
deriving Inhabited

/-- The on-L1 portal contract storage. Mirrors `TEEPortal.sol`. -/
structure PortalState where
  /-- Σ deposits − Σ releases. -/
  locked : Nat
  /-- `$isWithdrawalSpent`: `ExitFinalDigest`s already consumed. The
      replay set for `T_l1withdraw`. -/
  withdrawals_spent : Hash → Bool
  /-- L1 outbox per-leaf consumption tracker. Used redundantly by
      `T_l1withdraw` and as the *primary* replay barrier for
      `T_recover_msg`. -/
  consumed_outbox : Nat × Nat → Bool
  /-- `$teeBindings`: ECDSA addr ↦ paired Grumpkin `(x, y)`. The pair is
      bound at the L1 inbox content hash (`TEEPortal.sol::addTee` plus
      `AssertedTokenContract::consume_signer_registration`). -/
  tee_bindings : EthAddr → Option (Field × Field)
  /-- `ROLLUP_VERSION` immutable; migration boundary. -/
  rollup_version : Nat
  /-- `$l2Bridge`: paired AssertedToken contract address. -/
  l2_bridge : Field
  /-- `$initialized`: one-shot init flag. -/
  initialized : Bool
  /-- `Caps.sol` — orthogonal to safety. -/
  caps : CapsState
  /-- `$frozen` + four snapshot fields; irreversible once `Some`. -/
  freeze : Option FrozenSnap
  /-- `$isForcedExitNullifierSpent`: replay set for `T_recover_notes`.
      Keyed by the L2 nullifier identity (a 32-byte field element on the
      L1 side; same bytes either way). -/
  forced_exit_nullifiers_spent : Nullifier → Bool

/-- The committee-guaranteed slice of L2 state. -/
structure L2Trusted where
  /-- only writable from L1. -/
  l1_to_l2_msgs : L1L2Msg → Bool
  /-- only writable from public AVM; carries `approved_signers`. -/
  public_data : Nat → Field
  /-- committee-built. -/
  archive : List BlockHash
  /-- proven subset of `archive` (the rollup's proven checkpoints). -/
  proven_archive : MRoot → Bool
  /-- write-anywhere; dedup'd by the committee. -/
  nullifiers : Nullifier → Bool
  /-- derived from `kpi` via committee-enforced rules. -/
  tx_effects : TxHash → TxEffects

structure GlobalState where
  portal : PortalState
  l2 : L2Trusted

/-- §1 State ancestry (`s' ⊑ s`).

    Structural-inclusion relation under which every monotone slice of
    `s'` is contained in `s`'s. By (A4) plus committee-enforced
    monotonicity (C1) and the write-once-true semantics of the
    `approved_signers` and `tee_bindings` registries, `s' ⊑ s` iff
    there exists a sequence of honest transitions taking `s'` to `s`.
    We capture this *structurally* — not via trace position — so
    reasoning is local on the pair `(s', s)`.

    Consequence used downstream: if `s' ⊑ s` and `β ∈ s'.l2.archive`,
    then `β ∈ s.l2.archive` and any Merkle-membership proof against
    `s'.l2.archive` survives in `s` (A4). -/
def StateAncestor (s' s : GlobalState) : Prop :=
  -- Archive: prefix (append-only — A4)
  s'.l2.archive <+: s.l2.archive ∧
  -- Proven archive: subset
  (∀ r, s'.l2.proven_archive r = true → s.l2.proven_archive r = true) ∧
  -- L1L2Msgs: subset (committee-enforced append-only)
  (∀ m, s'.l2.l1_to_l2_msgs m = true → s.l2.l1_to_l2_msgs m = true) ∧
  -- Nullifiers: subset (committee-enforced append-only with dedup; C1)
  (∀ ν, s'.l2.nullifiers ν = true → s.l2.nullifiers ν = true) ∧
  -- TEE bindings: subset (only T_register_pk extends them; entries persist)
  (∀ a, s'.portal.tee_bindings a ≠ none →
        s'.portal.tee_bindings a = s.portal.tee_bindings a) ∧
  -- Replay sets: monotone
  (∀ d, s'.portal.withdrawals_spent d = true → s.portal.withdrawals_spent d = true) ∧
  (∀ ν, s'.portal.forced_exit_nullifiers_spent ν = true →
        s.portal.forced_exit_nullifiers_spent ν = true) ∧
  -- (Milestone H prep) Outbox-consumption set: monotone. Once
  -- a slot has been consumed by `T_l1withdraw` / `T_recover_msg`,
  -- it stays consumed. `applyL1Withdraw` / `applyRecoverMsg` only
  -- set entries to true; other `apply*` functions don't touch
  -- `consumed_outbox`. This monotonicity is what threads
  -- "two distinct successful releases at the same outbox slot
  -- contradict each other" through trace induction.
  (∀ p, s'.portal.consumed_outbox p = true → s.portal.consumed_outbox p = true) ∧
  -- (Milestone H prep) Freeze: monotone. Once frozen at `snap`, the
  -- bridge stays frozen at the *same* `snap` (the freeze is one-shot
  -- per `Step.freeze`'s premise). This is what lets pre-freeze
  -- `T_l1withdraw` events' burn txs propagate into the freeze
  -- snapshot's archive, closing the cross-path
  -- `T_l1withdraw` × `T_recover_notes` disjointness argument.
  (∀ snap, s'.portal.freeze = some snap → s.portal.freeze = some snap) ∧
  -- L2 bridge: invariant (one-shot init field; pinned at deploy time)
  s'.portal.l2_bridge = s.portal.l2_bridge

@[inherit_doc StateAncestor]
infix:50 " ⊑ " => StateAncestor

/-- Reflexivity of `⊑`. -/
theorem StateAncestor.refl : ∀ s : GlobalState, s ⊑ s := by
  intro s
  refine ⟨List.prefix_rfl, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_⟩
  · intro _ h; exact h
  · intro _ h; exact h
  · intro _ h; exact h
  · intro _ _; rfl
  · intro _ h; exact h
  · intro _ h; exact h
  · intro _ h; exact h
  · intro _ h; exact h
  · rfl

/-- Transitivity of `⊑`. -/
theorem StateAncestor.trans : ∀ s₁ s₂ s₃ : GlobalState,
    s₁ ⊑ s₂ → s₂ ⊑ s₃ → s₁ ⊑ s₃ := by
  intro s₁ s₂ s₃ h₁₂ h₂₃
  obtain ⟨ha₁, hp₁, hm₁, hn₁, ht₁, hw₁, hf₁, hco₁, hfr₁, hb₁⟩ := h₁₂
  obtain ⟨ha₂, hp₂, hm₂, hn₂, ht₂, hw₂, hf₂, hco₂, hfr₂, hb₂⟩ := h₂₃
  refine ⟨?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_⟩
  · exact ha₁.trans ha₂
  · intro r h; exact hp₂ r (hp₁ r h)
  · intro m h; exact hm₂ m (hm₁ m h)
  · intro ν h; exact hn₂ ν (hn₁ ν h)
  · intro a h
    have h' := ht₁ a h
    have hne : s₂.portal.tee_bindings a ≠ none := by
      rw [← h']; exact h
    exact h'.trans (ht₂ a hne)
  · intro d h; exact hw₂ d (hw₁ d h)
  · intro ν h; exact hf₂ ν (hf₁ ν h)
  · intro p h; exact hco₂ p (hco₁ p h)
  · intro snap h; exact hfr₂ snap (hfr₁ snap h)
  · exact hb₁.trans hb₂

------------------------------------------------------------------------------
-- ## §6 Validation predicates (skeleton, one level shy of full expansion)
------------------------------------------------------------------------------

/-- Inputs to `e_sign_note` for a transfer or burn step. Mirrors
    `signer.ts::TokenOperation`. -/
structure SpendInputs where
  input_notes : List AssertedNote
  /-- per-note creation effects (one entry per `input_notes` item). -/
  creation_effects : List TxEffects
  anchor : BlockHash
  addr_preimage : Bytes
  nsk : Bytes
deriving Inhabited

/-- Inputs to `e_sign_claim` for a deposit-claim step. -/
structure ClaimInputs where
  l1_msg : L1L2Msg
  secret : Bytes
  recipient : AztecAddr
  amount : Nat
  anchor : BlockHash
  membership : MPath
  required_nullifier : Nullifier
deriving Inhabited

/-- Atomic predicates that compose `EnclaveSpendValid`. Each one matches
    a bullet of FORMAL_SPEC §6. The remaining `opaque` bodies are filled
    in incrementally without re-doing higher proofs. -/
opaque addr_preimage_ok : Bytes → AztecAddr → Prop
opaque nsk_ok : Bytes → Bytes → Prop
opaque ancestor_effects_proof_ok : TxEffects → BlockHash → L2Trusted → Prop
opaque siloed_unique_match : TxEffects → AssertedNote → Prop

/-- §6 atom (Milestone A): the silo'd note hash `n` is one of the entries
    in the tx's `oxideTeeNotes` DA log payload. State-independent: the
    log is part of the committee-derived `TxEffects`. Mirrors
    `validation.nr::validate_siloed_note_hash_in_tee_notes` /
    `signer.ts::validateSiloedNoteHashInTeeNotes` (both check `count ==
    1` against the extracted `tee_notes` array; we model membership
    here, with extraction-failure cases handled by the caller's
    operation-context recovery — Milestone C). -/
def has_log_tee_notes (tx : TxEffects) (n : Field) : Prop :=
  n ∈ tx.tee_notes

/-- §6 atom (Milestone A): the tx's `oxideTeeRequiredNullifiers` DA log
    payload equals `rs` exactly. State-independent. Mirrors the impl's
    `validate_required_nullifiers` flow which extracts the log and
    asserts each non-zero entry appears once in `tx.nullifiers`; we
    model the *equality* of the extracted log to the expected list,
    deferring the inclusion-in-`nullifiers` check to the impl's
    AVM-derived effects. -/
def has_log_required_nullifiers (tx : TxEffects) (rs : List Nullifier) : Prop :=
  rs = tx.tee_required_nullifiers

/-- §6 atom (Milestone A): the tx's `oxideTeeMetadata` DA log payload
    decodes to `(signer.1, signer.2, anc)`. State-independent. Mirrors
    `da_extractors.ts::extractMetadata` / `da.nr::extract_metadata_da_component`.
    The metadata being `none` (extraction failure) renders this false,
    which is the safe rejection path. -/
def has_log_metadata
    (tx : TxEffects) (signer : Field × Field) (anc : BlockHash) : Prop :=
  tx.tee_metadata = some (signer.1, signer.2, anc)

/-- §6 atom (Milestone A): the tx's `oxideTeeExitMessageHashes` DA log
    payload equals `hs` exactly. State-independent. Mirrors
    `da_extractors.ts::extractExitMessageHashes`. -/
def has_log_exit_message_hashes (tx : TxEffects) (hs : List Hash) : Prop :=
  hs = tx.tee_exit_message_hashes

/-- §6 ancestor-chain predicate. `ancestor_chain anc₁ anc₂ l2` holds iff
    both anchors live in some commonly-proven archive root. The body
    unfolds to: ∃ a proven archive root `r` such that both `anc₁` and
    `anc₂` admit Merkle-membership proofs to `r` (the same predicate
    that `archive_contains_block` packages, inlined here because that
    helper is defined later in the file).

    The full impl semantics (an archive-tree path from a past anchor
    to a later anchor) is *strictly stronger* than this; we model the
    weaker "co-proven membership" form because:

      * It is what `EnclaveSpendValid.monotone` actually needs (the
        Merkle-membership of both anchors persists along `⊑` regardless
        of relative order).
      * It is structurally derivable from `StateAncestor`'s
        `proven_archive` subset conjunct + the `l2`-independence of
        Merkle membership, so monotonicity is a *theorem* rather than
        an axiom.

    The strictly-stronger ordered form (FORMAL_SPEC §6: "anc₁ precedes
    anc₂ in archive order") would also be monotone (under archive
    prefix-monotonicity), but is not required for any current proof. -/
def ancestor_chain (anc₁ anc₂ : BlockHash) (l2 : L2Trusted) : Prop :=
  ∃ (r : MRoot) (π₁ π₂ : MPath),
    l2.proven_archive r = true ∧
    merkle_in (block_hash_as_field anc₁) r π₁ ∧
    merkle_in (block_hash_as_field anc₂) r π₂

/-- The §12 S-1 load-bearing predicate: the signer's Grumpkin pubkey is
    in `approved_signers` at the operation's anchor block (the spend's
    `sp.anchor`), verified via Merkle proof against
    `BlockHeader.state.partial.publicDataTree.root` of that anchor.

    Per DESIGN.md:158 — *"a membership proof `noteSignerPublicKey` →
    `publicDataTreeRoot` → current `anchorBlockHash`"* — the predicate
    is rooted at the **operation's** anchor, not at the prior
    `metadata.anchor_block_hash` and not at the PXE head.

    Today the implementation reads at the PXE head:
    `signer.ts:508` and `signer.ts:732` carry
    `TODO: validate that the signer is registered on L1` (skip the
    check entirely); `validation.nr::validate_signer_registration`
    reads via `UtilityContext::new()` rather than via a Merkle proof
    at `operation.anchor_block_hash`. PXE head is forward of the
    operation anchor, so retroactive registrations pass the impl
    check but fail the spec-correct check. -/
opaque enclave_pk_registered_at : (Field × Field) → BlockHash → L2Trusted → Prop

/-- Monotonicity of `enclave_pk_registered_at` along `⊑`. The registry
    is a write-once-true projection of `public_data` at slot
    `APPROVED_SIGNERS_SLOT` (see §11); once a `(pkX, pkY)` pair is in
    the slot at any block, every later block sees it too. The
    Merkle-proof body for the registered-at predicate is opaque, so we
    state monotonicity as an axiom; once expanded, it discharges from
    `consume_signer_registration` only ever writing `true` and (A4). -/
axiom enclave_pk_registered_monotone :
  ∀ (s' s : GlobalState) (pk : Field × Field) (anc : BlockHash),
    s' ⊑ s →
    enclave_pk_registered_at pk anc s'.l2 →
    enclave_pk_registered_at pk anc s.l2

/-- Monotonicity of `ancestor_effects_proof_ok` along `⊑`. The predicate
    expands to a Merkle path from `tx` (via a sponge-blob hash) to the
    block header at `anc`, then up the archive tree. Both the archive
    (prefix-monotone along `⊑`) and the public-data root reachable from
    a block in the archive are append-only; by (A4) the proof persists.
    Stated axiomatically while the body remains opaque. -/
axiom ancestor_effects_proof_monotone :
  ∀ (s' s : GlobalState) (tx : TxEffects) (anc : BlockHash),
    s' ⊑ s →
    ancestor_effects_proof_ok tx anc s'.l2 →
    ancestor_effects_proof_ok tx anc s.l2

/-- Monotonicity of `ancestor_chain` along `⊑` — **theorem, not axiom**.

    With `ancestor_chain` defined structurally (above) as
    "co-membership in some proven archive root," monotonicity reduces
    to:

      * The proven-archive map is monotone along `⊑` (`StateAncestor`'s
        `proven_archive` subset conjunct, position 2).
      * `archive_contains_block β r` is independent of `l2` (the
        predicate is `∃ π, merkle_in (block_hash_as_field β) r π`,
        no `l2` reference) — so it transports trivially.

    Hence the same `r` witnesses both sides. Closes one of the three
    §6 monotonicity axioms; `bridge_solvency`'s trust footprint is
    unchanged (this axiom was not on its list, but `Legit.monotone`
    threaded it via `EnclaveSpendValid.monotone`). -/
theorem ancestor_chain_monotone :
    ∀ (s' s : GlobalState) (anc₁ anc₂ : BlockHash),
      s' ⊑ s →
      ancestor_chain anc₁ anc₂ s'.l2 →
      ancestor_chain anc₁ anc₂ s.l2 := by
  intro s' s anc₁ anc₂ h_anc h
  obtain ⟨r, π₁, π₂, h_proven, h_in_1, h_in_2⟩ := h
  exact ⟨r, π₁, π₂, h_anc.2.1 r h_proven, h_in_1, h_in_2⟩

/-- Reconstruct the TEE-signed Poseidon2 preimage from a note's bound
    attestation, in the NOTE domain. -/
opaque tee_signed_data_for_note : AssertedNote → TeeSignedData

/-- The Grumpkin signer pubkey embedded in the note's attestation
    (carried via the `oxideTeeMetadata` log on the creation tx). -/
opaque note_signer : AssertedNote → Field × Field

/-- The metadata anchor block hash bound into the note's attestation. -/
opaque note_anchor : AssertedNote → BlockHash

/-- `sha256_to_field(DOMAIN_MAGIC ‖ chainId ‖ portal ‖ stealth_tag)`,
    where `stealth_tag = sha256_to_field(secret ‖ recipient)`. The
    stealth-address recipient identity (FORMAL_SPEC §11). -/
opaque stealth_recipient_hash : Bytes → AztecAddr → EthAddr → Nat → Field

/-- Compute the L1L2 message nullifier — the per-deposit replay barrier.
    Source: `signer.ts:422`; `TEEPortal.sol::CONSTANT_SECRET_HASH`. -/
opaque nullifier_for_l1_msg : L1L2Msg → Field → Nullifier

/-- A note's siloed nullifier (Aztec stdlib `siloNullifier`). -/
opaque nullifier_of_note : AssertedNote → Nullifier

/-- A note's siloed (token-binding) note hash. -/
opaque silo : AssertedNote → Field

/-- §6 EnclaveNoteValid: the per-note conjuncts of `EnclaveSpendValid`,
    each bound to that note's *creation* tx effects. The
    `enclave_pk_registered_at` check lives in `EnclaveSpendValid` (not
    here), because per DESIGN.md:158 it is verified at the operation's
    anchor — which is `sp.anchor`, not `note_anchor n`. -/
def EnclaveNoteValid (s : GlobalState)
    (n : AssertedNote) (tx : TxEffects) : Prop :=
  ancestor_effects_proof_ok tx (note_anchor n) s.l2 ∧
  siloed_unique_match tx n ∧
  has_log_tee_notes tx (silo n) ∧
  has_log_required_nullifiers tx (tee_signed_data_for_note n).required_nullifiers ∧
  has_log_metadata tx (note_signer n) (note_anchor n) ∧
  verify_grumpkin_schnorr (note_signer n)
                          (poseidon2_serialize (tee_signed_data_for_note n))
                          n.signature

/-- §6 EnclaveSpendValid: per-note checks plus the preamble (address +
    NSK), the ancestor-chain step, and the operation-anchor signer-
    registry check (S-1). -/
def EnclaveSpendValid (s : GlobalState) (sp : SpendInputs) : Prop :=
  sp.creation_effects.length = sp.input_notes.length ∧
  addr_preimage_ok sp.addr_preimage
    ((sp.input_notes.head?.map AssertedNote.owner).getD default) ∧
  nsk_ok sp.nsk sp.addr_preimage ∧
  (∀ p ∈ sp.input_notes.zip sp.creation_effects,
      EnclaveNoteValid s p.fst p.snd) ∧
  (∀ n ∈ sp.input_notes, ancestor_chain (note_anchor n) sp.anchor s.l2) ∧
  -- S-1: each note's signer must be in `approved_signers` at the
  -- operation's anchor (DESIGN.md:158).
  (∀ n ∈ sp.input_notes, enclave_pk_registered_at (note_signer n) sp.anchor s.l2)

/-- §6 Operation context. Aggregates the operation-level state the TEE
    sees at sign-time: the per-input spends (`spend`, multi-input via
    `SpendInputs`), the deposits being claimed, the new notes being
    created, the optional exits, and the current Grumpkin signer plus
    its per-exit signatures. Field naming is disjoint from `SpendInputs`'s
    `creation_effects` so the per-spend and op-level scopes never
    collide (FORMAL_SPEC §6 §3.2). -/
structure OperationContext where
  spend : SpendInputs                  -- per-input spends + op anchor
  deposits : List ClaimInputs          -- deposits claimed in this op
  created : List AssertedNote          -- created notes (subject to NOTE attestations)
  exits : List ExitMsg                 -- L2→L1 exits emitted
  signer : Field × Field               -- this op's TEE Grumpkin pubkey
  exit_sigs : List GrumpkinSig         -- one per exit (paired)
deriving Inhabited

/-- The canonical EXIT-domain `TeeSignedData` preimage that the
    operation's `e_sign_exit` builds (signer.ts:584-697 + types.ts:64-86).
    Used by both `tee_sign_exit_ok` (operation-level binding) and
    `tee_sign_exit_chained_ok` (existential at the chained-cosig level).

    Field map:
      * `domain := EXIT`
      * `anchor_block_hash := op.spend.anchor`
      * `token_address := s.portal.l2_bridge` (coerced to `AztecAddr` —
        same `Nat` wrapper, see §3.5)
      * `signed_commitment := exit.message_hash` (coerced to `Field` via
        `hash_as_field` — `Fr.fromBuffer` in the impl)
      * `required_nullifiers := {null(in) | in ∈ op.inputs} ∪
        {nullifier_for_l1_msg(d) | d ∈ op.deposits}`
      * `tee_notes := {silo(c) | c ∈ op.created}`
      * `exit_message_hashes := {e.message_hash | e ∈ op.exits}`
        (each coerced via `hash_as_field`; today MAX_EXITS = 1 by §12 F-1).

    By `poseidon2_collision_free` (A2), the serialization of this
    record is unique up to its field values — so a verified Schnorr
    signature over `poseidon2_serialize (canonicalExitTsd …)` pins the
    operation context's `(anchor, token, h_exit, req_nulls, tee_notes,
    exits)` exactly. This is the load-bearing piece for L5 / Step 3. -/
def canonicalExitTsd
    (anchor : BlockHash) (token : Field) (h_exit : Hash)
    (req_nulls : List Nullifier) (tee_notes : List Field)
    (exits : List Hash) : TeeSignedData :=
  { domain := TeeDomain.EXIT,
    anchor_block_hash := anchor,
    token_address := field_as_aztec_addr token,
    signed_commitment := hash_as_field h_exit,
    required_nullifiers := req_nulls,
    tee_notes := tee_notes,
    exit_message_hashes := exits.map hash_as_field }

/-- The canonical `TeeSignedData{EXIT, ...}` Schnorr check for an exit
    attestation. **Body unfolded** (TODO Step 2): builds the canonical
    EXIT-domain preimage via `canonicalExitTsd`, Poseidon2-serializes
    it, and runs `verify_grumpkin_schnorr` against the (signer, sig)
    pair. By `grumpkin_schnorr_unforgeable` (A1g), success implies that
    the secret key paired to `signer` produced `sig` over this exact
    preimage. -/
def tee_sign_exit_ok
    (anchor : BlockHash) (token : Field) (h_exit : Hash)
    (req_nulls : List Nullifier) (tee_notes : List Field)
    (exits : List Hash) (signer : Field × Field)
    (sig : GrumpkinSig) : Prop :=
  verify_grumpkin_schnorr signer
    (poseidon2_serialize
       (canonicalExitTsd anchor token h_exit req_nulls tee_notes exits))
    sig

/-- §6 EnclaveExitValid (rewritten over `OperationContext`):

    1. every input spend is valid (`EnclaveSpendValid`);
    2. value conservation `Σ inputs + Σ deposits = Σ created + exit`;
    3. the EXIT-domain Grumpkin-Schnorr signature `op.exit_sig` is bound
       to the canonical TeeSignedData{EXIT, ...} preimage;
    4. the op's signer pubkey is in `approved_signers` at `op.spend.anchor`
       (DESIGN.md:158 — same load-bearing check as `EnclaveSpendValid`).

    The forward binding `exit.message_hash ∈ <new tx>.l2_to_l1_msgs` is
    *not* enforced here (the new tx's effects do not exist at sign
    time). Discharged at Step 2 by `EnclaveFinalValid.exit_message_in`,
    and for downstream-spend safety by per-spend
    `has_log_exit_message_hashes` inside `EnclaveSpendValid`. -/
def EnclaveExitValid (s : GlobalState) (op : OperationContext)
    (exit : ExitMsg) (exit_sig : GrumpkinSig) : Prop :=
  EnclaveSpendValid s op.spend ∧
  op.spend.input_notes.foldl (fun acc n => acc + n.amount) 0 +
    op.deposits.foldl (fun acc d => acc + d.amount) 0 =
    op.created.foldl (fun acc n => acc + n.amount) 0 + exit.amount ∧
  tee_sign_exit_ok
    op.spend.anchor
    s.portal.l2_bridge
    exit.message_hash
    (op.spend.input_notes.map nullifier_of_note ++
       op.deposits.map ClaimInputs.required_nullifier)
    (op.created.map silo)
    (op.exits.map ExitMsg.message_hash)
    op.signer
    exit_sig ∧
  enclave_pk_registered_at op.signer op.spend.anchor s.l2

/-- §6 EnclaveFinalValid (L1 ECDSA cosig over a proven archive).

    Decomposed (FORMAL_SPEC §6 §3.1) into named atoms so the L5 lemma
    can cite each one. The Step-1 enclave's pubkey must be registered
    at `archive_root` (DESIGN.md:244), not merely at the operation
    anchor — this is the analogue of the spend-side registry check,
    re-anchored at archive-root for the final step. -/
structure FinalCtx where
  archive_root : MRoot
  exit_message_hash : Hash
  tx_hash : TxHash
  /-- The Step-1 (Grumpkin) attestation's metadata-anchor block hash. -/
  exit_metadata_anchor : BlockHash
  /-- The Step-1 enclave's Grumpkin pubkey (recovered from the metadata log). -/
  exit_metadata_signer : Field × Field
  /-- The Step-1 Grumpkin signature being chained from. -/
  exit_sig : GrumpkinSig
  /-- The Step-2 ECDSA signer's L1 address. -/
  signer_addr : EthAddr
  /-- The Step-2 ECDSA signature. -/
  ecdsa_sig : EcdsaSig
deriving Inhabited

/-- The block hash `β` belongs to the L2 archive at archive root `r`.
    **Body unfolded** (TODO Step 2): there exists a Merkle path proving
    `block_hash_as_field β` is a leaf of the archive tree rooted at
    `r`. The byte-identity coercion `block_hash_as_field` matches the
    impl's archive-leaf encoding (block hashes are stored as Field
    elements in the archive tree).

    Persistence under archive growth is (A4) `merkle_monotone`: once
    `(β, r, π)` is a valid membership triple, it stays valid for every
    later state. This makes `archive_contains_block` automatically
    monotone along `⊑` without a separate axiom. -/
def archive_contains_block (β : BlockHash) (r : MRoot) : Prop :=
  ∃ (π : MPath), merkle_in (block_hash_as_field β) r π

/-- The public-data anchor block at archive root `r`. The name is a
    historical misnomer — the function returns a `BlockHash` that
    `enclave_pk_registered_at` uses to look up `BlockHeader.state.partial.
    publicDataTree.root` of the most recent block at archive position
    `r`. Kept **opaque** (projection function with no inductive body
    — the §6 atom expansion of TODO Step 2 documents what it projects
    rather than substituting a body). Discharging the axiom below
    requires a structural model of the archive tree, which is out of
    scope for Step 2. -/
opaque public_data_root_of : MRoot → BlockHash

/-- The block returned by `public_data_root_of r` is itself a leaf of
    the archive tree at root `r`. By construction in the impl: the
    public-data anchor is the most recent block in the archive at root
    `r`, hence in the archive at that root. The forward implication
    plus (A4) `merkle_monotone` is what lets L5 (TODO Step 3) chain the
    Step-1 enclave's `enclave_pk_registered_at` check at the
    `public_data_root_of`-projected anchor back to a registry-membership
    fact at the archive root. Stated axiomatically — discharging it
    requires a body for `public_data_root_of`'s projection plus the
    underlying archive-tree structure (neither of which we expose). -/
axiom public_data_root_of_in_archive :
  ∀ (r : MRoot), archive_contains_block (public_data_root_of r) r

/-- The Step-1 EXIT-domain Grumpkin-Schnorr check at the final-step
    level. **Body unfolded** (TODO Step 2): there exists an operation
    context `(token, req_nulls, tee_notes, exits)` over which the
    canonical EXIT-domain preimage was Schnorr-signed. The L1 side
    does not see the operation context's per-tx fields (those live in
    the L2 trusted slice's `tx_effects`); it only sees the metadata
    anchor and the exit-message hash, plus the archive root. The
    existential captures that *some* canonical preimage matches the
    signature; combined with `archive_contains_block metadata_anchor
    archive_root` (a separate conjunct in `EnclaveFinalValid`), this
    binds the signature to the operation's L2 effects.

    The `archive_root` parameter is intentionally not used in the
    body — the binding to `archive_root` lives in the
    `archive_contains_block ctx.exit_metadata_anchor ctx.archive_root`
    conjunct of `EnclaveFinalValid` (FORMAL_SPEC §6 line 302) rather
    than inside the Schnorr preimage itself (the impl's
    `TeeSignedData{EXIT, …}` does not include `archive_root`).

    By `poseidon2_collision_free` (A2) plus
    `grumpkin_schnorr_unforgeable` (A1g), the existential witnesses
    `(token, req_nulls, tee_notes, exits)` are uniquely determined by
    `(metadata_anchor, h_exit, signer, sig)`. L5 (TODO Step 3)
    extracts them by re-running the verify and reading the preimage
    off `op.exit_sig`. -/
def tee_sign_exit_chained_ok
    (_archive_root : MRoot) (h_exit : Hash)
    (metadata_anchor : BlockHash) (signer : Field × Field)
    (sig : GrumpkinSig) : Prop :=
  ∃ (token : Field) (req_nulls : List Nullifier)
    (tee_notes : List Field) (exits : List Hash),
    tee_sign_exit_ok metadata_anchor token h_exit
                     req_nulls tee_notes exits signer sig

def EnclaveFinalValid (s : GlobalState) (ctx : FinalCtx) : Prop :=
  -- The archive root is proven on L1.
  s.l2.proven_archive ctx.archive_root = true ∧
  -- Step-1 metadata anchor is in the archive (Merkle proof against archive_root).
  archive_contains_block ctx.exit_metadata_anchor ctx.archive_root ∧
  -- Step-1 EXIT-domain Grumpkin-Schnorr is well-formed and chained to archive_root.
  tee_sign_exit_chained_ok ctx.archive_root ctx.exit_message_hash
                           ctx.exit_metadata_anchor ctx.exit_metadata_signer
                           ctx.exit_sig ∧
  -- DESIGN.md:244 — Step-1 enclave's pubkey is in `approved_signers` at
  -- the archive_root's public-data root (not merely at `ctx.exit_metadata_anchor`).
  enclave_pk_registered_at ctx.exit_metadata_signer
                           (public_data_root_of ctx.archive_root)
                           s.l2 ∧
  -- Step-2 ECDSA: signature verifies over `ExitFinalDigest`, signer is
  -- in the L1 binding registry.
  verify_ecdsa ctx.signer_addr
               (exit_final_digest ctx.archive_root
                                  (withdrawal_digest ctx.tx_hash ctx.exit_message_hash)
                                  ctx.exit_message_hash)
               ctx.ecdsa_sig ∧
  s.portal.tee_bindings ctx.signer_addr ≠ none

/-- Inputs to `e_sign_forced` for a post-freeze forced-exit step. -/
structure ForcedExitInputs where
  spend : SpendInputs
  amount : Nat
  recipient : EthAddr
  nullifiers : List Nullifier
  freeze : FrozenSnap
deriving Inhabited

/-- The L2 archive-root associated with a block's archive position. Opaque
    coercion bridging `BlockHash` and the archive root (typed `MRoot`)
    used in `FrozenSnap.archive_root`, `FinalCtx.archive_root`, and the
    `ForcedExitDigest` / `ExitFinalDigest` preimages. -/
opaque anchor_archive_root : BlockHash → MRoot

/-- The (frozen-archive) nullifier set against which `T_recover_notes`
    must show non-inclusion. Modelled opaquely; the Noir verifier's
    public-input contract is the load-bearing semantics. -/
opaque frozen_nullifiers : FrozenSnap → Nullifier → Bool

/-- §6 EnclaveForcedExitValid: per-spend validity, value conservation
    against `amount`, and the **S-2** binding that the operation's anchor
    is exactly the freeze's archive anchor.

    Without this binding, the TEE's non-inclusion preflight runs against
    `operation.anchorBlockHeader.state.partial.nullifierTree.root` while
    the Noir verifier (and the L1 cosig) is over `freeze.archive_root`.
    The two diverge whenever `operation.anchor < freeze.archive_root`,
    leaving room for the cosig to be issued for a nullifier that was
    already nullified between the two roots. The Noir verifier still
    catches the bad case under the standard public-input contract, but
    the spec / proof requires the binding explicit so L6's cross-path
    disjointness goes through against this code path. -/
def EnclaveForcedExitValid (s : GlobalState) (fe : ForcedExitInputs) : Prop :=
  EnclaveSpendValid s fe.spend ∧
  -- S-2: operation anchor's archive root = freeze.archive_root.
  anchor_archive_root fe.spend.anchor = fe.freeze.archive_root ∧
  -- value conservation: Σ in.amount = amount
  fe.spend.input_notes.foldl (fun acc n => acc + n.amount) 0 = fe.amount ∧
  -- non-inclusion of each provided nullifier in the frozen archive's
  -- nullifier tree (the Noir verifier's load-bearing claim).
  (∀ ν ∈ fe.nullifiers, frozen_nullifiers fe.freeze ν = false)

/-- §6 EnclaveClaimValid: the deposit-claim attestation. The TEE recomputes
    the inbox `messageHash` from `(secret, recipient, portal, chainId, amount,
    leafIndex)` via `getClaimContentHash(stealth_recipient_hash(...), amount)`
    (FORMAL_SPEC §11), and folds the message nullifier into
    `requiredNullifiers`. -/
def EnclaveClaimValid (s : GlobalState) (ci : ClaimInputs) : Prop :=
  ci.l1_msg.amount = ci.amount ∧
  ci.required_nullifier = nullifier_for_l1_msg ci.l1_msg s.portal.l2_bridge ∧
  -- inbox membership against the anchor's L1L2 message tree (opaque)
  merkle_in ci.l1_msg.recipient_hash
            ⟨ci.l1_msg.leaf_index⟩  -- placeholder: model the anchor's L1L2 root opaquely
            ci.membership

/-- Inputs to the `T_recover_notes` cosig, mirroring `FinalCtx` but
    bound to `ForcedExitDigest` instead of `ExitFinalDigest`. The fields
    are exactly the public inputs to `FORCED_EXIT_VERIFIER`
    (`(archive_root, amount, recipient, ν₀..ν_n)`) plus the L1-side
    ECDSA cosig pair `(signer_addr, ecdsa_sig)`.

    Defined here (in §6) rather than in §5 because `LegitExit.forced`
    (§7, TODO Step 4) and the `forced_exit_verifier_sound` axiom both
    reference it — Lean requires the type to be in scope when its
    consumer is defined. -/
structure ForcedExitCtx where
  archive_root : MRoot
  amount : Nat
  recipient : EthAddr
  nullifiers : List Nullifier
  signer_addr : EthAddr
  ecdsa_sig : EcdsaSig
deriving Inhabited

/-- Noir-verifier acceptance for the forced-exit proof. Public inputs:
    `(archive_root, amount, recipient, ν₀..ν_n)`. Body opaque; the
    `forced_exit_verifier_sound` axiom (Step 4) gives the soundness
    contract: acceptance ⇒ existence of a `Legit s_pre_freeze` chain
    summing to `amount` whose siloed nullifiers exactly match the
    public-input set and are non-included in the frozen archive's
    nullifier tree. Pulled forward (out of §5) so `LegitExit.forced`
    can reference it. -/
opaque ForcedExitVerifierAccepts : MRoot → Nat → EthAddr → List Nullifier → Prop

/-- (Milestone G fix G2) **L1 outbox membership predicate.**

    `OutboxMembership txh exit_msg_hash epoch leafIdx` holds iff the
    L2→L1 message at outbox slot `(epoch, leafIdx)` is the exit
    message hashed to `exit_msg_hash`, published by the burn tx
    `txh`. Mirrors the L1 portal's outbox membership check
    `outbox.consume(epoch, leafIdx, l2ToL1Message)` in
    `TEEPortal.sol::withdraw` / `withdrawPendingMessage`, which
    asserts the L1 outbox tree at the given slot contains a leaf
    matching the recomputed message hash.

    Body opaque — the predicate's semantics are committee-enforced
    via the L2→L1 outbox tree's structural invariants (every L2→L1
    message lives at exactly one position in the outbox tree, fixed
    at L2 block-build time). The two structural facts we need from
    it are captured by `outbox_slot_unique` (slot is a function of
    `(txh, h_exit)`) and the membership premise added to
    `Step.l1withdraw` / `Step.recover_msg`. -/
opaque OutboxMembership : TxHash → Hash → Nat → Nat → Prop

/-- (Milestone G fix G2) **Outbox slot uniqueness:** the L1 outbox
    slot `(epoch, leafIdx)` is functionally determined by
    `(burn tx hash, exit message hash)`.

    *Justification:* the L2→L1 outbox tree assigns each L2→L1 message
    to exactly one position based on the L2 block + tx + intra-tx
    message-index. A given burn tx publishes its exit message(s)
    deterministically; the L1 outbox sees them at a fixed
    `(epoch, leafIdx)` per message. So if `OutboxMembership txh
    h e₁ l₁` and `OutboxMembership txh h e₂ l₂` both hold, then
    `(e₁, l₁) = (e₂, l₂)`.

    *Closes Gap G2 (`formal/TODO.md` Milestone G):* combined with
    `consumed_outbox` monotonicity (L8a / L6a), this prevents two
    `T_l1withdraw` / `T_recover_msg` events from same burn tx +
    same exit message from succeeding (the second targets the same
    outbox slot, which is already consumed by the first). -/
axiom outbox_slot_unique :
  ∀ (txh : TxHash) (h_exit : Hash)
    (e₁ l₁ e₂ l₂ : Nat),
    OutboxMembership txh h_exit e₁ l₁ →
    OutboxMembership txh h_exit e₂ l₂ →
    (e₁, l₁) = (e₂, l₂)

------------------------------------------------------------------------------
-- ## §7 Legit (inductive)
--
-- A note `n` is **legit at state s** iff it can be traced through valid
-- enclave attestations back to an L1 deposit message that has been
-- honestly consumed on L2. The induction has two arms:
--
--   `claim` — base case (no input notes): the note is minted directly
--            from a deposit `m ∈ s.l2.l1_to_l2_msgs` with matching
--            amount and stealth-tag.
--
--   `spend` — inductive step: ≥ 1 input note (each itself `Legit s'`
--            for some ancestor `s' ⊑ s`), optional deposits (in
--            `s.l2.l1_to_l2_msgs`), conservation, all input/deposit
--            nullifiers in `s.l2.nullifiers`, signed via `e_sign_note`.
--
-- The spend arm uses an *ancestor state* `s' ⊑ s` (§1) explicitly:
-- this is what makes `Legit.monotone` go through, since `Legit s' n`
-- can be lifted to `Legit s n` (under monotonicity of the slices that
-- `Legit` reads). See FORMAL_SPEC §7.
------------------------------------------------------------------------------

inductive Legit : GlobalState → AssertedNote → Prop where
  /-- (claim) base case: 1 inbox message → 1 minted note. -/
  | claim (s : GlobalState) (n : AssertedNote) (m : L1L2Msg) (secret : Bytes)
          (h_msg : s.l2.l1_to_l2_msgs m = true)
          (h_amt : m.amount = n.amount)
          (h_null : s.l2.nullifiers (nullifier_for_l1_msg m s.portal.l2_bridge) = true)
          (h_stealth :
              -- m's recipient_hash is the stealth-tag of (secret, n.owner)
              -- bound to this rollup's portal/chainId. The portal/chainId
              -- pair is recovered from `s.portal` (l2_bridge / rollup_version
              -- + the L1 portal address embedded in the L2 contract storage).
              ∃ portal chainId,
                m.recipient_hash =
                  stealth_recipient_hash secret n.owner portal chainId)
          (h_claim : ∃ ci : ClaimInputs,
                      EnclaveClaimValid s ci ∧
                      ci.l1_msg = m ∧
                      ci.required_nullifier =
                        nullifier_for_l1_msg m s.portal.l2_bridge ∧
                      ci.amount = n.amount ∧
                      -- the canonical NOTE-domain TeeSignedData for `n`
                      -- includes the claim nullifier in `required_nullifiers`
                      -- and `silo n` in `tee_notes`.
                      ci.required_nullifier ∈
                        (tee_signed_data_for_note n).required_nullifiers ∧
                      silo n ∈ (tee_signed_data_for_note n).tee_notes)
          : Legit s n

  /-- (spend) inductive step: ≥ 1 input note, optionally with deposits,
      with conservation and a NOTE-domain attestation binding `silo n`
      and the input/deposit nullifiers. -/
  | spend (s s' : GlobalState) (h_anc : s' ⊑ s)
          (n : AssertedNote)
          (inputs : List AssertedNote) (deposits : List L1L2Msg)
          (h_inputs_nonempty : inputs ≠ [])
          (h_inputs_legit : ∀ n' ∈ inputs, Legit s' n')
          (h_inputs_nulled : ∀ n' ∈ inputs,
                              s.l2.nullifiers (nullifier_of_note n') = true)
          (h_deposits_l1 : ∀ d ∈ deposits, s.l2.l1_to_l2_msgs d = true)
          (h_deposits_nulled : ∀ d ∈ deposits,
                                 s.l2.nullifiers
                                   (nullifier_for_l1_msg d s.portal.l2_bridge) = true)
          (h_sig : ∃ sp : SpendInputs,
                    sp.input_notes = inputs ∧
                    EnclaveSpendValid s sp ∧
                    -- All input nullifiers in required_nullifiers of n's NOTE preimage:
                    (∀ n' ∈ inputs,
                       nullifier_of_note n' ∈
                         (tee_signed_data_for_note n).required_nullifiers) ∧
                    -- All deposit nullifiers in required_nullifiers of n's NOTE preimage:
                    (∀ d ∈ deposits,
                       nullifier_for_l1_msg d s.portal.l2_bridge ∈
                         (tee_signed_data_for_note n).required_nullifiers) ∧
                    -- n's silo'd hash bound in tee_notes:
                    silo n ∈ (tee_signed_data_for_note n).tee_notes)
          : Legit s n

/-- An exit message is **legit at state s** iff it is the exit arm of a
    successful `e_sign_exit` whose input notes are all `Legit s'` for
    some ancestor state `s' ⊑ s`, with conservation, co-output `Legit`
    witnesses, all input/deposit nullifiers in `s.l2.nullifiers`, and
    a valid `EnclaveExitValid` whose canonical exit-message hash binds
    `(e.recipient, e.amount)`.

    Mirrors `Legit.spend`'s shape — the spec form (FORMAL_SPEC §7) has
    no claim arm: every exit must consume ≥ 1 input note. The ancestor
    state `s' ⊑ s` lets `LegitExit.monotone` carry through cleanly,
    same as `Legit.monotone`. -/
inductive LegitExit : GlobalState → ExitMsg → Prop where
  /-- (exit) sole constructor. Premises in TODO Step 1 order:

        ① `op.spend.input_notes ≠ []` — at least one input note;
        ② every input is `Legit s'` (witnessed at the ancestor state);
        ③ every co-output note `c ∈ op.created` is `Legit s` (post-state
           legitimacy of the change notes);
        ④ every input's nullifier is in `s.l2.nullifiers` (the input
           was spent on L2);
        ⑤ every deposit's L1L2Msg is in `s.l2.l1_to_l2_msgs`, and its
           computed nullifier is in `s.l2.nullifiers` (deposit consumed);
        ⑥ value conservation `Σ inputs + Σ deposits = e.amount + Σ created`;
        ⑦ `EnclaveExitValid s op e σ` — the §6 attestation predicate;
        ⑧ `e.recipient` and `e.amount` match the canonical preimage
           bound by σ via `e.message_hash = canonical_exit_hash
           e.recipient e.amount` (sha256-collision-freeness on the
           message preimage gives uniqueness). -/
  | exit (s s' : GlobalState) (h_anc : s' ⊑ s)
         (e : ExitMsg) (op : OperationContext) (σ : GrumpkinSig)
         (h_in_exits : e ∈ op.exits)
         (h_inputs_nonempty : op.spend.input_notes ≠ [])
         (h_inputs_legit : ∀ n' ∈ op.spend.input_notes, Legit s' n')
         (h_created_legit : ∀ c ∈ op.created, Legit s c)
         (h_inputs_nulled :
             ∀ n' ∈ op.spend.input_notes,
               s.l2.nullifiers (nullifier_of_note n') = true)
         (h_deposits_l1 :
             ∀ d ∈ op.deposits, s.l2.l1_to_l2_msgs d.l1_msg = true)
         (h_deposits_nulled :
             ∀ d ∈ op.deposits,
               s.l2.nullifiers
                 (nullifier_for_l1_msg d.l1_msg s.portal.l2_bridge) = true)
         (h_conservation :
             op.spend.input_notes.foldl (fun acc n => acc + n.amount) 0 +
               op.deposits.foldl (fun acc d => acc + d.amount) 0 =
               e.amount + op.created.foldl (fun acc c => acc + c.amount) 0)
         (h_enclave_valid : EnclaveExitValid s op e σ)
         (h_canonical : e.message_hash = canonical_exit_hash e.recipient e.amount)
         : LegitExit s e

  /-- (forced) post-freeze emergency-recovery arm. Distinct from `exit`
      because the forced-exit path has fundamentally different semantics:
      the source notes are L2-*alive* at freeze time (NOT nullified on
      L2 — the L2 may have stalled or the user simply never initiated a
      withdraw), so they cannot satisfy `exit`'s `h_inputs_nulled :
      s.l2.nullifiers (nullifier_of_note n') = true` premise. There is
      also no Schnorr EXIT-cosig — the L1 verifies a Noir ZK proof
      (`FORCED_EXIT_VERIFIER.verify`) over the public-input contract
      plus an ECDSA over `ForcedExitDigest`.

      Premises (FORMAL_SPEC §6 `EnclaveForcedExitValid` + the
      Noir-verifier contract — see `forced_exit_verifier_sound`):

        ① the (recipient, amount) of `e` match the forced-exit context's
           public inputs;
        ② canonical-hash binding `e.message_hash =
           canonical_exit_hash e.recipient e.amount` — synthesized
           since the forced exit has no native L2→L1 message; the
           release-event's identifier is `byNullifiers fctx.nullifiers`
           rather than `byDigest`, so `message_hash` is a tag for
           §8 bookkeeping only;
        ③ the Noir verifier accepts the proof on the supplied public
           inputs `(archive_root, amount, recipient, nullifiers)`. By
           the `forced_exit_verifier_sound` axiom, this implies
           existence of a `Legit s_pre_freeze` chain summing to
           `amount` whose siloed nullifiers exactly match
           `fctx.nullifiers` and are non-included in the frozen
           archive's nullifier tree.

      The Legit chain is *implicit* in the verifier acceptance — the
      axiom existentially provides the inputs, the freeze snap, and
      the s_pre_freeze state. §8 / Step 6 will unpack the existential
      at use-site to bookkeep disjointness against `LegitExit.exit`'s
      L2-spent inputs (via `L6_partition_disjoint_inputs`). -/
  | forced (s : GlobalState) (e : ExitMsg) (fctx : ForcedExitCtx)
           (h_recipient : e.recipient = fctx.recipient)
           (h_amount : e.amount = fctx.amount)
           (h_canonical : e.message_hash = canonical_exit_hash e.recipient e.amount)
           (h_verifier_accepts :
               ForcedExitVerifierAccepts fctx.archive_root fctx.amount
                                         fctx.recipient fctx.nullifiers)
           : LegitExit s e

------------------------------------------------------------------------------
-- ## §5 Honest transitions (L1-side, modeled at the level relevant to
--    L8 / L6). The transitions below capture only the replay-protection
--    fragments of each operation; the cosig / outbox / amount checks are
--    orthogonal to the lemmas they discharge.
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
--
-- We turn the per-step replay-protection fragments above (`withdrawL1`,
-- `recoverNotes`, `recoverMsg`, `freezePortal`) into a complete `Step`
-- relation `Step : GlobalState → Transition → GlobalState → Prop`, plus
-- a `Trace` record / `WellFormedTrace` predicate that pins what an
-- honest execution looks like at the trace level.
--
-- Each `Step` constructor specifies:
--   (i)   the trusted-L2 update (archive / msgs / nullifiers slice);
--   (ii)  the portal update (locked / replay sets / tee_bindings / freeze);
--   (iii) the per-step replay-set guard (refusal of duplicate withdrawals,
--         outbox leaves, or forced-exit nullifiers).
--
-- The L2 block step is modelled non-deterministically: any post-`l2`
-- such that `s ⊑ s'` is admissible. This subsumes any committee-
-- compliant `kpi → effects` derivation under (C1)–(C5) of §2, since
-- the adversary's free choices only affect what gets *added* to the
-- monotone slices of `L2Trusted`.
--
-- Releases (`T_l1withdraw`, `T_recover_msg`, `T_recover_notes`) emit
-- `ReleaseEvent`s; `T_deposit` emits `DepositEvent`s; the other three
-- transitions (`T_l2_block`, `T_freeze`, `T_register_pk`) emit
-- nothing. `actualReleased τ` and `depositedSum τ` sum the per-event
-- amounts over the whole trace.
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
      slot is set, the bridge has at least `exit.amount` locked, and
      (Milestone E) the exit's hash is the canonical
      `getWithdrawContentHash`-equivalent of `(recipient, amount)`
      — the L1 portal's `withdraw` function recomputes this from
      the call args, so any successful step satisfies it. -/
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
      -- Milestone E: the exit's message hash is the canonical hash of
      -- its `(recipient, amount)` preimage. Mirrors the L1 portal's
      -- `withdraw` flow which recomputes `messageHash :=
      -- getWithdrawContentHash(recipient, amount)` from the call
      -- args before binding it into `ExitFinalDigest`.
      exit.message_hash = canonical_exit_hash exit.recipient exit.amount →
      -- Milestone G fix G2: the (epoch, leafIdx) pair is the
      -- burn tx's outbox slot for this exit message. Mirrors the
      -- L1 portal's `outbox.consume(epoch, leafIdx, message)`
      -- membership check, which asserts the L1 outbox tree at the
      -- given slot contains a leaf matching the recomputed message
      -- hash. Combined with `outbox_slot_unique`, this prevents
      -- an adversary from claiming the same burn tx's exit at two
      -- different slots (which the consumed_outbox replay barrier
      -- alone wouldn't block).
      OutboxMembership ctx.tx_hash exit.message_hash epoch leafIdx →
      Step s (Transition.T_l1withdraw ctx exit epoch leafIdx)
             (applyL1Withdraw s ctx exit epoch leafIdx)

  /-- Post-freeze message recovery. Pre: frozen at `snap`, `epoch` is
      ≤ snap's frozen epoch, valid TEE cosig at the frozen archive
      root, outbox leaf not yet consumed, locked sufficient,
      and (Milestone E) `exit.message_hash` is the canonical hash of
      its `(recipient, amount)` preimage — same shape as the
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
      -- Milestone E: same canonical-hash binding as `T_l1withdraw`.
      exit.message_hash = canonical_exit_hash exit.recipient exit.amount →
      -- Milestone G fix G2: same outbox-membership premise as
      -- `T_l1withdraw` (the post-freeze recovery flow shares the
      -- L1 outbox check; `withdrawPendingMessage` calls
      -- `outbox.consume` against the same outbox tree).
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

  /-- Freeze. Pre: not yet frozen, **and (Milestone G fix G3) the
      snap's archive root captures every block in the current trusted
      archive**. The latter premise mirrors the impl: `freeze()` reads
      the current proven-archive root from the rollup contract and
      copies it into `$frozen.archiveRoot`, so every block already in
      the rollup's archive is by construction in `snap.archive_root`'s
      tree. Without this premise, an adversarial trace could call
      `T_freeze` with a stale `archive_root` that misses prior burn
      txs, breaking the pre-freeze vs. post-freeze cross-path
      disjointness on which the §8 injection theorem (Milestone H)
      depends. Post: `freeze = some snap`. -/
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
    `initial` if no steps). Mirrors the TODO.md Step-0 specification. -/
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

/-- Σ release.amount over a trace. Replaces the §8 opaque shim. -/
def actualReleased (τ : Trace) : Nat :=
  (releases τ).foldl (fun acc r => acc + r.amount) 0

/-- Σ deposit.amount over a trace. Replaces the §8 opaque shim. -/
def depositedSum (τ : Trace) : Nat :=
  (deposits τ).foldl (fun acc d => acc + d.amount) 0

------------------------------------------------------------------------------
-- ## §9 L8 — replay-set monotonicity
--
-- Two parallel arguments: one for `withdrawals_spent` (T_l1withdraw),
-- one for `forced_exit_nullifiers_spent` (T_recover_notes). The proofs
-- mirror the v0 pattern.
------------------------------------------------------------------------------

/-- L8a: a successful `withdrawL1` step records the digest as spent. -/
theorem L8a_records_withdrawal :
    ∀ s s' digest, withdrawL1 s digest = some s' →
      s'.withdrawals_spent digest = true := by
  intros s s' digest h
  unfold withdrawL1 at h
  by_cases hSpent : s.withdrawals_spent digest = true
  · simp [hSpent] at h
  · simp [hSpent] at h
    rw [← h]
    simp

/-- L8a: a digest already in `withdrawals_spent` cannot be re-withdrawn. -/
theorem L8a_replay_rejected :
    ∀ s digest, s.withdrawals_spent digest = true →
      withdrawL1 s digest = none := by
  intros s digest h
  unfold withdrawL1
  simp [h]

/-- L8a: no two successful `withdrawL1` calls share a digest. -/
theorem L8a_no_double_withdraw :
    ∀ s s' s'' digest,
      withdrawL1 s digest = some s' →
      withdrawL1 s' digest = some s'' → False := by
  intros s s' s'' digest h₁ h₂
  have hSpent : s'.withdrawals_spent digest = true :=
    L8a_records_withdrawal s s' digest h₁
  have hNone : withdrawL1 s' digest = none :=
    L8a_replay_rejected s' digest hSpent
  rw [hNone] at h₂
  exact Option.noConfusion h₂

/-- Helper: `List.any` is `true` iff some element satisfies the predicate. -/
private theorem any_eq_true_iff_exists {α : Type _}
    (p : α → Bool) (xs : List α) :
    xs.any p = true ↔ ∃ x ∈ xs, p x = true := by
  induction xs with
  | nil => simp
  | cons x xs ih =>
    simp [List.any, ih]

/-- L8b: a successful `recoverNotes` step records every supplied nullifier. -/
theorem L8b_records_forced_exit :
    ∀ s s' nulls, recoverNotes s nulls = some s' →
      ∀ ν ∈ nulls, s'.forced_exit_nullifiers_spent ν = true := by
  intros s s' nulls h ν hν
  unfold recoverNotes at h
  by_cases hAny : nulls.any s.forced_exit_nullifiers_spent = true
  · simp [hAny] at h
  · simp [hAny] at h
    rw [← h]
    simp [hν]

/-- L8b: if any supplied nullifier is already spent, `recoverNotes` rejects. -/
theorem L8b_replay_rejected :
    ∀ s nulls,
      (∃ ν ∈ nulls, s.forced_exit_nullifiers_spent ν = true) →
      recoverNotes s nulls = none := by
  intros s nulls hExists
  unfold recoverNotes
  have : nulls.any s.forced_exit_nullifiers_spent = true := by
    rw [any_eq_true_iff_exists]; exact hExists
  simp [this]

/-- L8b: a nullifier consumed by a successful `recoverNotes` cannot be
    consumed again by any subsequent `recoverNotes` that includes it. -/
theorem L8b_no_double_forced_exit :
    ∀ s s' s'' nulls₁ nulls₂ ν,
      ν ∈ nulls₁ →
      ν ∈ nulls₂ →
      recoverNotes s nulls₁ = some s' →
      recoverNotes s' nulls₂ = some s'' → False := by
  intros s s' s'' nulls₁ nulls₂ ν hν₁ hν₂ h₁ h₂
  have hSpent : s'.forced_exit_nullifiers_spent ν = true :=
    L8b_records_forced_exit s s' nulls₁ h₁ ν hν₁
  have hNone : recoverNotes s' nulls₂ = none :=
    L8b_replay_rejected s' nulls₂ ⟨ν, hν₂, hSpent⟩
  rw [hNone] at h₂
  exact Option.noConfusion h₂

------------------------------------------------------------------------------
-- ## §9 L3 — cross-tx replay via `req_nulls`
------------------------------------------------------------------------------

/-- Committee uniqueness: the same nullifier cannot appear in two distinct
    tx effects in the trusted L2 state. This is (C1) from §2 of the spec,
    enforced by the rollup state-transition function. -/
axiom committee_nullifier_uniqueness :
  ∀ (l2 : L2Trusted) (txh₁ txh₂ : TxHash) (ν : Nullifier),
    txh₁ ≠ txh₂ →
    ν ∈ (l2.tx_effects txh₁).nullifiers →
    ν ∈ (l2.tx_effects txh₂).nullifiers → False

/-- L3: if a note's attestation requires a non-empty nullifier set `R`, no
    two distinct tx effects can each contain all of `R`. -/
theorem L3_req_nulls_unique_tx :
    ∀ (l2 : L2Trusted) (R : List Nullifier) (txh₁ txh₂ : TxHash),
      txh₁ ≠ txh₂ →
      (∃ ν ∈ R, True) →
      (∀ ν ∈ R, ν ∈ (l2.tx_effects txh₁).nullifiers) →
      (∀ ν ∈ R, ν ∈ (l2.tx_effects txh₂).nullifiers) →
      False := by
  intros l2 R txh₁ txh₂ hNeq hNonempty hSub₁ hSub₂
  obtain ⟨ν, hνR, _⟩ := hNonempty
  exact committee_nullifier_uniqueness l2 txh₁ txh₂ ν hNeq (hSub₁ ν hνR) (hSub₂ ν hνR)

------------------------------------------------------------------------------
-- ## §9 L6 — recovery monotonicity (`T_recover_msg` outbox slice)
--
-- Mirrors L8a/L8b for the third replay set: `consumed_outbox`. The
-- cross-path disjointness — that a balance recoverable through
-- `T_recover_msg` is *not* recoverable through `T_recover_notes` —
-- is closed at the Boolean level by `L6_cross_path_disjoint` and at
-- the per-input level by `L6_partition_disjoint_inputs` (TODO Step 4),
-- conditional on a trace-IH-supplied witness that the recover_msg
-- side's nullifier is in the frozen archive's nullifier tree.
------------------------------------------------------------------------------

/-- L6a: a successful `recoverMsg` step records the outbox leaf. -/
theorem L6a_records_outbox :
    ∀ s s' epoch leafIdx,
      recoverMsg s epoch leafIdx = some s' →
      s'.consumed_outbox (epoch, leafIdx) = true := by
  intros s s' epoch leafIdx h
  unfold recoverMsg at h
  by_cases hC : s.consumed_outbox (epoch, leafIdx) = true
  · simp [hC] at h
  · simp [hC] at h
    rw [← h]
    simp

/-- L6a: an already-consumed outbox leaf cannot be re-consumed. -/
theorem L6a_replay_rejected :
    ∀ s epoch leafIdx,
      s.consumed_outbox (epoch, leafIdx) = true →
      recoverMsg s epoch leafIdx = none := by
  intros s epoch leafIdx h
  unfold recoverMsg
  simp [h]

/-- L6a: no two successful `recoverMsg` calls share an outbox leaf. -/
theorem L6a_no_double_consume :
    ∀ s s' s'' epoch leafIdx,
      recoverMsg s epoch leafIdx = some s' →
      recoverMsg s' epoch leafIdx = some s'' → False := by
  intros s s' s'' epoch leafIdx h₁ h₂
  have hC : s'.consumed_outbox (epoch, leafIdx) = true :=
    L6a_records_outbox s s' epoch leafIdx h₁
  have hNone : recoverMsg s' epoch leafIdx = none :=
    L6a_replay_rejected s' epoch leafIdx hC
  rw [hNone] at h₂
  exact Option.noConfusion h₂

/-- L6 cross-path disjointness: a balance recoverable through one path
    is not recoverable through the other. The argument:
      - if `T_recover_msg` succeeds, the source notes' nullifiers were
        consumed on L2 before the freeze, so they sit in the frozen
        archive's nullifier tree (i.e. `frozen_nullifiers snap ν = true`);
      - `T_recover_notes`'s Noir proof must show non-inclusion of those
        nullifiers in the frozen archive — i.e. `frozen_nullifiers snap ν = false`.
    These are mutually exclusive. The full proof requires a faithful
    encoding of the Noir verifier's public-input contract. -/
theorem L6_cross_path_disjoint :
    ∀ (snap : FrozenSnap) (ν : Nullifier),
      -- A nullifier consumed via `T_recover_msg` (i.e. its source note's
      -- nullifier is in the frozen archive) cannot also be claimed via
      -- `T_recover_notes` (which proves non-inclusion):
      frozen_nullifiers snap ν = true →
      frozen_nullifiers snap ν = false →
      False := by
  intros snap ν hIn hOut
  rw [hIn] at hOut
  exact Bool.noConfusion hOut

/-- **L6 — Noir forced-exit verifier soundness contract** (TODO Step 4).

    The soundness axiom for `FORCED_EXIT_VERIFIER.verify`'s public-input
    contract. If the verifier accepts on public inputs `(archive_root,
    amount, recipient, nullifiers)`, then there exists:

      * a `FrozenSnap` whose archive root matches the claimed
        `archive_root` (i.e., the verifier's `archive_root` corresponds
        to a real freeze snapshot);
      * a "pre-freeze" state `s_pre_freeze` at which the proof was
        soundly generated (the burn-tx nullifier tree at freeze time);
      * a list of source notes `inputs` such that:
        - **(i)**   every input is `Legit s_pre_freeze`;
        - **(ii)**  the inputs' siloed nullifiers exactly match the
                   public-input set `nullifiers`;
        - **(iii)** input amounts sum to `amount` (value conservation);
        - **(iv)**  every nullifier is *non-included* in the frozen
                   archive's nullifier tree (`frozen_nullifiers snap ν =
                   false`) — i.e., the source notes were L2-alive at
                   freeze time, not yet spent.

    The recipient is *not* constrained by the axiom: the Noir circuit's
    recipient binding is circuit-internal (the prover demonstrates
    ownership via NSK and authorizes a specific L1 `recipient` as part
    of the proof's witness; the public input is a pass-through). For
    the §8 injection, the recipient binding is captured by
    `LegitExit.forced`'s `h_recipient : e.recipient = fctx.recipient`
    premise — equivalently, the LegitExit is parameterized by the
    recipient that actually receives the funds.

    Justified by the Noir verifier's EUF-CMA over its public inputs
    (zero-knowledge proof system soundness) — out of proof scope per
    FORMAL_SPEC §0. **The Noir circuit does not yet exist in this tree**:
    `FORCED_EXIT_VERIFIER` is integrated as the `IVerifier` interface
    and tests use `MockForcedExitVerifier` (l1-contracts/test/oxide/
    fixtures/MockForcedExitVerifier.sol). The axiom captures the *spec*
    contract that the eventual circuit must satisfy. The impl's
    `signForcedExitFinalization` (signer.ts:801-805) currently checks
    non-inclusion against `operation.anchorBlockHeader.state.partial.
    nullifierTree.root` rather than the frozen archive — FORMAL_SPEC §12
    S-2; the spec is the source of truth, the impl must catch up. -/
axiom forced_exit_verifier_sound :
  ∀ (archive_root : MRoot) (amount : Nat) (recipient : EthAddr)
    (nullifiers : List Nullifier),
    nullifiers ≠ [] →
    ForcedExitVerifierAccepts archive_root amount recipient nullifiers →
    ∃ (snap : FrozenSnap) (s_pre_freeze : GlobalState)
      (inputs : List AssertedNote),
      snap.archive_root = archive_root ∧
      (∀ n' ∈ inputs, Legit s_pre_freeze n') ∧
      inputs.map nullifier_of_note = nullifiers ∧
      inputs.foldl (fun acc n => acc + n.amount) 0 = amount ∧
      (∀ ν ∈ nullifiers, frozen_nullifiers snap ν = false)

/-- **L6 (recover_notes legitimacy)** — direct from `forced_exit_verifier_sound`
    + `LegitExit.forced` constructor.

    A successful `T_recover_notes` step at state `s` produces a
    `LegitExit s e` chain whose recipient/amount match the release
    event. The artificial exit message is `{recipient := fctx.recipient,
    amount := fctx.amount, message_hash := canonical_exit_hash …}`
    (the forced exit emits no native L2→L1 message, so the
    `message_hash` is synthesized to satisfy `h_canonical`).

    **Standalone** — unlike `L5_l1withdraw_legit_exit` /
    `recover_msg_legitimacy`, this lemma takes no trace-IH-supplied
    hypotheses. The verifier-soundness axiom self-contains the chain. -/
theorem recover_notes_legitimacy
    (s s_post : GlobalState) (fctx : ForcedExitCtx)
    (h_step : Step s (Transition.T_recover_notes fctx) s_post) :
    ∃ (e : ExitMsg),
      LegitExit s e ∧
      e.recipient = fctx.recipient ∧
      e.amount = fctx.amount ∧
      e.message_hash =
        canonical_exit_hash fctx.recipient fctx.amount := by
  -- Extract the verifier-acceptance witness from the Step.
  -- Pattern positions (10 names — first index `s` is auto-pinned by
  -- unification with the goal's `Step s …`):
  --   _ (=fctx, also unified with the goal), snap, h_freeze, h_archive,
  --   h_ne_nulls, h_unspent, h_ecdsa, h_bindings, h_verifier, h_amount.
  cases h_step with
  | recover_notes _ snap _h_freeze _h_archive _h_ne_nulls _h_unspent
                  _h_ecdsa _h_bindings h_verifier _h_amount =>
    -- Synthesize the exit message: recipient/amount come from fctx,
    -- message_hash is the canonical hash of (recipient, amount).
    refine ⟨{ recipient := fctx.recipient,
              amount := fctx.amount,
              message_hash := canonical_exit_hash fctx.recipient fctx.amount },
            ?_, rfl, rfl, rfl⟩
    -- Apply LegitExit.forced. All bindings are `rfl` because we
    -- constructed the exit message to satisfy them.
    exact LegitExit.forced s _ fctx rfl rfl rfl h_verifier

-- Note: `recover_msg_legitimacy` mirrors `L5_l1withdraw_legit_exit` and
-- depends on `L5_assemble_legit_exit` (defined later in §9 L5). We
-- therefore state and prove it after the L5 section to satisfy
-- forward-reference constraints. See line below the L5 lemmas.

/-- **L6 partition (per-input disjointness)** — combines
    `L6_cross_path_disjoint` (frozen-archive Boolean exclusivity) with
    `forced_exit_verifier_sound` clause (iv) (recover_notes inputs are
    unfrozen) and the recover_msg-side fact that recover_msg inputs
    are L2-spent before freeze (and hence in the frozen archive).

    Statement: any recover_msg input note (whose nullifier was emitted
    before freeze) and any recover_notes input note (whose nullifier
    was *not* emitted before freeze) have distinct siloed nullifiers.
    This is the load-bearing disjointness for §8's injection: φ maps
    recover_msg releases and recover_notes releases to distinct
    `LegitExit` chains because their input notes are necessarily
    distinct.

    **The `recover_msg` side is conditional**: the hypothesis
    `frozen_nullifiers snap (nullifier_of_note n_msg) = true` says
    "this recover_msg input was L2-spent before freeze". Establishing
    this from a `T_recover_msg` step requires modelling that the burn
    tx that emitted the outbox message ran in a pre-freeze epoch
    (its `tx_effects` were committed to the rollup before the freeze
    boundary). That model expansion is part of Step 6.

    **The `recover_notes` side is unconditional**: clause (iv) of
    `forced_exit_verifier_sound` directly gives `frozen_nullifiers snap
    ν = false` for every nullifier in the verifier's public input. -/
theorem L6_partition_disjoint_inputs :
    ∀ (snap : FrozenSnap) (n_msg n_forced : AssertedNote),
      frozen_nullifiers snap (nullifier_of_note n_msg) = true →
      frozen_nullifiers snap (nullifier_of_note n_forced) = false →
      nullifier_of_note n_msg ≠ nullifier_of_note n_forced := by
  intros snap n_msg n_forced h_in h_out h_eq
  apply L6_cross_path_disjoint snap (nullifier_of_note n_msg) h_in
  rw [h_eq]
  exact h_out

/-- **L6 partition** — Step 4's headline lemma, replacing the v0.1
    `True` placeholder. Composes the per-input disjointness above into
    a usable building block for §8's injection.

    For any pair `(release_msg, release_forced)` of post-freeze
    releases (one via `T_recover_msg`, one via `T_recover_notes`),
    given:
      * the recover_msg's underlying source-note nullifier is in the
        frozen archive (provided by the trace-IH at use-site, since
        the burn tx emitted before freeze);
      * the recover_notes's nullifier-set membership (extracted from
        `forced_exit_verifier_sound` clause (iv));
    the two releases have *distinct* identifiers — the recover_msg's
    identifier is `byOutbox epoch leafIdx`, the recover_notes's is
    `byNullifiers ν₀..ν_n`, and per-path `L8a` / `L6a` already prevent
    intra-path replay. Cross-path uniqueness follows from
    `L6_partition_disjoint_inputs`.

    The full §8 partition statement (the injection from post-freeze
    releases to disjoint `LegitExit` chains) is assembled at Step 6
    once the trace induction visits each release in order. -/
theorem L6_partition :
    ∀ (snap : FrozenSnap) (n_msg n_forced : AssertedNote),
      frozen_nullifiers snap (nullifier_of_note n_msg) = true →
      frozen_nullifiers snap (nullifier_of_note n_forced) = false →
      nullifier_of_note n_msg ≠ nullifier_of_note n_forced :=
  L6_partition_disjoint_inputs

------------------------------------------------------------------------------
-- ## §9 L1a / L1b — the obligations that ground the safety theorem
--
-- L1 splits into two sub-lemmas mirroring the (claim) / (spend) arms
-- of `Legit` (FORMAL_SPEC §7). Together with `Legit.monotone` along
-- `⊑`, they discharge the bridge between TEE-attestation success and
-- inductively-defined legitimacy.
------------------------------------------------------------------------------

/-- The spec-form Grumpkin-Schnorr signature output, opaque. -/
opaque mockSig : GrumpkinSig

/-- The *spec form* of `e_sign_claim`: returns `some` exactly when
    `EnclaveClaimValid` holds. The implementation refines this. -/
noncomputable def spec_e_sign_claim
    (s : GlobalState) (ci : ClaimInputs) : Option GrumpkinSig :=
  if EnclaveClaimValid s ci then some mockSig else none

/-- The *spec form* of `e_sign_note`: returns `some` exactly when
    `EnclaveSpendValid` holds. The implementation refines this. -/
noncomputable def spec_e_sign_note
    (s : GlobalState) (sp : SpendInputs) : Option GrumpkinSig :=
  if EnclaveSpendValid s sp then some mockSig else none

/-- Helper: `EnclaveClaimValid` is monotone along `⊑`. The state-dependence
    is solely through `s.portal.l2_bridge`, which is invariant along `⊑`. -/
theorem EnclaveClaimValid.monotone
    (s' s : GlobalState) (ci : ClaimInputs) (h_anc : s' ⊑ s)
    (h : EnclaveClaimValid s' ci) : EnclaveClaimValid s ci := by
  obtain ⟨_, _, _, _, _, _, _, _, _, h_bridge⟩ := h_anc
  obtain ⟨h_amt, h_req, h_membership⟩ := h
  refine ⟨h_amt, ?_, h_membership⟩
  rw [← h_bridge]; exact h_req

/-- Helper: `EnclaveNoteValid` is monotone along `⊑`. The only
    state-dependent atom is `ancestor_effects_proof_ok`, lifted via its
    monotonicity axiom. -/
theorem EnclaveNoteValid.monotone
    (s' s : GlobalState) (n : AssertedNote) (tx : TxEffects)
    (h_anc : s' ⊑ s) (h : EnclaveNoteValid s' n tx) : EnclaveNoteValid s n tx := by
  obtain ⟨h_eff, h_silo_match, h_logs_tee, h_logs_req, h_logs_meta, h_sig_v⟩ := h
  exact ⟨ancestor_effects_proof_monotone s' s _ _ h_anc h_eff,
         h_silo_match, h_logs_tee, h_logs_req, h_logs_meta, h_sig_v⟩

/-- Helper: `EnclaveSpendValid` is monotone along `⊑`. Each
    state-dependent conjunct lifts via its respective monotonicity:
    `EnclaveNoteValid` (which threads `ancestor_effects_proof_monotone`),
    `ancestor_chain_monotone`, and `enclave_pk_registered_monotone`. -/
theorem EnclaveSpendValid.monotone
    (s' s : GlobalState) (sp : SpendInputs)
    (h_anc : s' ⊑ s) (h : EnclaveSpendValid s' sp) : EnclaveSpendValid s sp := by
  obtain ⟨h_len, h_addr, h_nsk, h_note_valid, h_chain, h_pk_reg⟩ := h
  refine ⟨h_len, h_addr, h_nsk, ?_, ?_, ?_⟩
  · intro p hp
    exact EnclaveNoteValid.monotone s' s _ _ h_anc (h_note_valid p hp)
  · intro n' hn'
    exact ancestor_chain_monotone s' s _ _ h_anc (h_chain n' hn')
  · intro n' hn'
    exact enclave_pk_registered_monotone s' s _ _ h_anc (h_pk_reg n' hn')

/-- Helper: `EnclaveExitValid` is monotone along `⊑`. Mirrors
    `EnclaveSpendValid.monotone`'s shape, with one new ingredient:
    `tee_sign_exit_ok` reads `s.portal.l2_bridge` (the L1 bridge's
    paired AssertedToken contract address). `⊑` guarantees
    `s'.portal.l2_bridge = s.portal.l2_bridge` (one-shot init field;
    `StateAncestor`'s last clause), so the Schnorr-cosig predicate
    transfers by direct rewrite. -/
theorem EnclaveExitValid.monotone
    (s' s : GlobalState) (op : OperationContext)
    (e : ExitMsg) (σ : GrumpkinSig)
    (h_anc : s' ⊑ s) (h : EnclaveExitValid s' op e σ) :
    EnclaveExitValid s op e σ := by
  obtain ⟨h_archive, h_proven, h_msgs, h_nulls, h_tee, h_w, h_fe, h_co, h_freeze_anc, h_bridge⟩ := h_anc
  obtain ⟨h_spend, h_cons, h_sig, h_pk_reg⟩ := h
  refine ⟨?_, h_cons, ?_, ?_⟩
  · exact EnclaveSpendValid.monotone s' s op.spend
            ⟨h_archive, h_proven, h_msgs, h_nulls, h_tee, h_w, h_fe, h_co, h_freeze_anc, h_bridge⟩
            h_spend
  · -- `tee_sign_exit_ok` reads `s.portal.l2_bridge`; `⊑` pins it.
    rw [← h_bridge]; exact h_sig
  · exact enclave_pk_registered_monotone s' s _ _
            ⟨h_archive, h_proven, h_msgs, h_nulls, h_tee, h_w, h_fe, h_co, h_freeze_anc, h_bridge⟩
            h_pk_reg

/-- §7 monotonicity of `Legit` along `⊑`.

    Lifts `Legit s' n` to `Legit s n` when `s' ⊑ s`. Required for L1b's
    inductive step: the input notes have `Legit` witnesses at some
    ancestor `s'`, but the conclusion is at the (later) state `s`.

    Proof: case analysis on `Legit s' n` (no recursion required — the
    `spend` arm threads its existing deep ancestor `s_inner ⊑ s'`
    through transitivity to obtain `s_inner ⊑ s`, and re-emits the same
    `h_inputs_legit` witnesses unchanged).

    * `Legit.claim` case: the L1L2-msg fact lifts via `⊑`'s
      `l1_to_l2_msgs` clause; the deposit-nullifier fact lifts via
      `⊑`'s `nullifiers` clause plus `l2_bridge` invariance; the
      `EnclaveClaimValid` body lifts via `EnclaveClaimValid.monotone`.
      Re-emit `Legit.claim` at `s`.

    * `Legit.spend` case: the IH-free trick — `Legit.spend` already
      carries `h_inputs_legit : ∀ n' ∈ inputs, Legit s_inner n'`
      witnessed at the deep ancestor `s_inner ⊑ s'`. Since
      `s_inner ⊑ s` by transitivity, we keep `s_inner` as the
      ancestor in the re-emitted `Legit.spend s s_inner ...`. The
      nullifier-emission and deposit-l1 facts lift via the respective
      `⊑` clauses; the signature body via `EnclaveSpendValid.monotone`. -/
theorem Legit.monotone :
    ∀ (s' s : GlobalState) (n : AssertedNote),
      s' ⊑ s → Legit s' n → Legit s n := by
  intro s' s n h_anc h_legit
  -- Decompose h_anc once for repeated use.
  obtain ⟨h_archive, h_proven, h_msgs, h_nulls, h_tee, h_w, h_fe, h_co, h_freeze_anc, h_bridge⟩ := h_anc
  cases h_legit with
  | claim _ _ m secret h_msg h_amt h_null h_stealth h_claim =>
    -- Lift the L1L2-msg / nullifier / claim-validity facts to `s`.
    have h_msg' : s.l2.l1_to_l2_msgs m = true := h_msgs m h_msg
    have h_null' : s.l2.nullifiers (nullifier_for_l1_msg m s.portal.l2_bridge)
                     = true := by
      rw [← h_bridge]; exact h_nulls _ h_null
    have h_claim' : ∃ ci : ClaimInputs,
                      EnclaveClaimValid s ci ∧
                      ci.l1_msg = m ∧
                      ci.required_nullifier =
                        nullifier_for_l1_msg m s.portal.l2_bridge ∧
                      ci.amount = n.amount ∧
                      ci.required_nullifier ∈
                        (tee_signed_data_for_note n).required_nullifiers ∧
                      silo n ∈ (tee_signed_data_for_note n).tee_notes := by
      obtain ⟨ci, hValid, h_l1_msg, h_req_null, h_amt_ci, h_in_req, h_in_tee⟩ :=
        h_claim
      refine ⟨ci, EnclaveClaimValid.monotone s' s ci ⟨h_archive, h_proven, h_msgs,
                  h_nulls, h_tee, h_w, h_fe, h_co, h_freeze_anc, h_bridge⟩ hValid,
              h_l1_msg, ?_, h_amt_ci, h_in_req, h_in_tee⟩
      rw [← h_bridge]; exact h_req_null
    exact Legit.claim s n m secret h_msg' h_amt h_null' h_stealth h_claim'
  | spend _ s_inner h_anc_inner _ inputs deposits h_ne
          h_inputs_legit h_inputs_nulled h_deposits_l1 h_deposits_nulled h_sig =>
    -- Chain ancestry: s_inner ⊑ s' ⊑ s ⇒ s_inner ⊑ s by transitivity.
    have h_inner_to_s : s_inner ⊑ s :=
      StateAncestor.trans s_inner s' s h_anc_inner
        ⟨h_archive, h_proven, h_msgs, h_nulls, h_tee, h_w, h_fe, h_co, h_freeze_anc, h_bridge⟩
    -- Lift the nullifier / deposit facts to `s`.
    have h_inputs_nulled' : ∀ n' ∈ inputs,
                              s.l2.nullifiers (nullifier_of_note n') = true := by
      intro n' hn'; exact h_nulls _ (h_inputs_nulled n' hn')
    have h_deposits_l1' : ∀ d ∈ deposits, s.l2.l1_to_l2_msgs d = true := by
      intro d hd; exact h_msgs _ (h_deposits_l1 d hd)
    have h_deposits_nulled' : ∀ d ∈ deposits,
                                s.l2.nullifiers
                                  (nullifier_for_l1_msg d s.portal.l2_bridge)
                                  = true := by
      intro d hd; rw [← h_bridge]; exact h_nulls _ (h_deposits_nulled d hd)
    have h_sig' : ∃ sp : SpendInputs,
                    sp.input_notes = inputs ∧
                    EnclaveSpendValid s sp ∧
                    (∀ n' ∈ inputs,
                       nullifier_of_note n' ∈
                         (tee_signed_data_for_note n).required_nullifiers) ∧
                    (∀ d ∈ deposits,
                       nullifier_for_l1_msg d s.portal.l2_bridge ∈
                         (tee_signed_data_for_note n).required_nullifiers) ∧
                    silo n ∈ (tee_signed_data_for_note n).tee_notes := by
      obtain ⟨sp, h_inputs_eq, h_valid, h_inputs_nbind,
              h_deposits_nbind, h_silo_n⟩ := h_sig
      refine ⟨sp, h_inputs_eq,
              EnclaveSpendValid.monotone s' s sp
                ⟨h_archive, h_proven, h_msgs, h_nulls, h_tee, h_w, h_fe, h_co, h_freeze_anc, h_bridge⟩
                h_valid,
              h_inputs_nbind, ?_, h_silo_n⟩
      intro d hd
      rw [← h_bridge]
      exact h_deposits_nbind d hd
    exact Legit.spend s s_inner h_inner_to_s n inputs deposits h_ne
            h_inputs_legit h_inputs_nulled' h_deposits_l1' h_deposits_nulled'
            h_sig'

/-- §7 monotonicity of `LegitExit` along `⊑`.

    Lifts `LegitExit s' e` to `LegitExit s e` when `s' ⊑ s`. Required
    for L5 (cosig ⇒ `LegitExit`): a `T_l1withdraw` step at `s` has a
    legitimacy witness rooted at some operation-level state
    `s_op ⊑ s`, but the constructed `LegitExit` will be reported at
    `s` (the post-step state) for the §8 trace induction.

    Proof: same shape as `Legit.monotone` — case analysis on the
    single `exit` constructor. The deep ancestor `s_inner ⊑ s'` chains
    to `s_inner ⊑ s` by transitivity; we keep `s_inner` as the
    ancestor in the re-emitted `LegitExit.exit`. Lift componentwise:

      * input legitimacy (`h_inputs_legit : ∀ n' ∈ ..., Legit s_inner n'`)
        is preserved unchanged at `s_inner`;
      * co-output legitimacy (`h_created_legit : ∀ c, Legit s' c`) lifts
        to `Legit s c` via `Legit.monotone`;
      * input/deposit nullifier-emission lifts via `⊑`'s `nullifiers`
        clause;
      * deposit-l1 lifts via `⊑`'s `l1_to_l2_msgs` clause; the
        `nullifier_for_l1_msg` factor lifts via `⊑`'s `l2_bridge`
        invariance plus the `nullifiers` clause;
      * `EnclaveExitValid` lifts via `EnclaveExitValid.monotone`;
      * `h_canonical` and `h_conservation` are state-independent. -/
theorem LegitExit.monotone :
    ∀ (s' s : GlobalState) (e : ExitMsg),
      s' ⊑ s → LegitExit s' e → LegitExit s e := by
  intro s' s e h_anc h_legit_exit
  -- Decompose `h_anc` once for repeated use; reconstruct on each call
  -- site that needs the full `⊑` (mirrors `Legit.monotone`'s style).
  obtain ⟨h_archive, h_proven, h_msgs, h_nulls, h_tee, h_w, h_fe, h_co, h_freeze_anc, h_bridge⟩ := h_anc
  cases h_legit_exit with
  | exit s_inner h_anc_inner _ op_ctx σ h_in_exits h_ne
         h_inputs_legit h_created_legit h_inputs_nulled
         h_deposits_l1 h_deposits_nulled h_cons h_enclave_valid h_canonical =>
    -- Chain ancestry: `s_inner ⊑ s' ⊑ s ⇒ s_inner ⊑ s`.
    have h_inner_to_s : s_inner ⊑ s :=
      StateAncestor.trans s_inner s' s h_anc_inner
        ⟨h_archive, h_proven, h_msgs, h_nulls, h_tee, h_w, h_fe, h_co, h_freeze_anc, h_bridge⟩
    -- Co-output legitimacy: lift each `Legit s' c` to `Legit s c`.
    have h_created_legit' : ∀ c ∈ op_ctx.created, Legit s c := by
      intro c hc
      exact Legit.monotone s' s c
              ⟨h_archive, h_proven, h_msgs, h_nulls, h_tee, h_w, h_fe, h_co, h_freeze_anc, h_bridge⟩
              (h_created_legit c hc)
    -- Input nullifier-emission: lift via `⊑`'s `nullifiers` clause.
    have h_inputs_nulled' : ∀ n' ∈ op_ctx.spend.input_notes,
                              s.l2.nullifiers (nullifier_of_note n') = true := by
      intro n' hn'; exact h_nulls _ (h_inputs_nulled n' hn')
    -- Deposit-l1: lift via `⊑`'s `l1_to_l2_msgs` clause.
    have h_deposits_l1' : ∀ d ∈ op_ctx.deposits,
                            s.l2.l1_to_l2_msgs d.l1_msg = true := by
      intro d hd; exact h_msgs _ (h_deposits_l1 d hd)
    -- Deposit-nullifier: nullifier-set lift + `l2_bridge` invariance.
    have h_deposits_nulled' : ∀ d ∈ op_ctx.deposits,
                                s.l2.nullifiers
                                  (nullifier_for_l1_msg d.l1_msg s.portal.l2_bridge)
                                  = true := by
      intro d hd
      rw [← h_bridge]
      exact h_nulls _ (h_deposits_nulled d hd)
    -- `EnclaveExitValid`: lift via the dedicated monotonicity helper.
    have h_enclave_valid' : EnclaveExitValid s op_ctx e σ :=
      EnclaveExitValid.monotone s' s op_ctx e σ
        ⟨h_archive, h_proven, h_msgs, h_nulls, h_tee, h_w, h_fe, h_co, h_freeze_anc, h_bridge⟩
        h_enclave_valid
    -- Re-emit `LegitExit.exit` at `s` with the lifted witnesses.
    exact LegitExit.exit s s_inner h_inner_to_s e op_ctx σ h_in_exits h_ne
            h_inputs_legit h_created_legit' h_inputs_nulled'
            h_deposits_l1' h_deposits_nulled' h_cons h_enclave_valid'
            h_canonical
  | forced _ fctx h_recipient h_amount h_canonical h_verifier =>
    -- The `forced` constructor's premises are entirely state-independent
    -- (recipient/amount/canonical bindings + verifier acceptance — none
    -- of these read `s.l2` or `s.portal`). Re-emit at the larger state.
    exact LegitExit.forced s e fctx h_recipient h_amount h_canonical h_verifier

/-- L1a (claim base case).

    A successful `e_sign_claim` paired with the matching L1L2-msg and
    nullifier state at `s` makes the minted note `Legit s n`. Discharges
    by applying the `Legit.claim` constructor: `EnclaveClaimValid s ci`
    gives `ci.required_nullifier = nullifier_for_l1_msg ci.l1_msg
    s.portal.l2_bridge` and the inbox-membership, while the caller's
    hypotheses pin the note's amount, stealth-tag, and signature
    binding to `ci`. -/
theorem L1a_claim_legit :
    ∀ (s : GlobalState) (ci : ClaimInputs) (σ : GrumpkinSig),
      spec_e_sign_claim s ci = some σ →
      ∀ (n : AssertedNote) (secret : Bytes),
        n.amount = ci.amount →
        s.l2.l1_to_l2_msgs ci.l1_msg = true →
        s.l2.nullifiers ci.required_nullifier = true →
        ci.required_nullifier ∈ (tee_signed_data_for_note n).required_nullifiers →
        silo n ∈ (tee_signed_data_for_note n).tee_notes →
        (∃ portal chainId,
            ci.l1_msg.recipient_hash =
              stealth_recipient_hash secret n.owner portal chainId) →
        Legit s n := by
  intro s ci σ h_sign n secret h_amt h_l1_msg h_null h_in_req h_in_tee h_stealth
  -- spec_e_sign_claim s ci = some _ ⇒ EnclaveClaimValid s ci, by definition
  -- of `spec_e_sign_claim` (the `if-then-else` over `EnclaveClaimValid`).
  have h_valid : EnclaveClaimValid s ci := by
    unfold spec_e_sign_claim at h_sign
    by_cases h : EnclaveClaimValid s ci
    · exact h
    · simp [h] at h_sign
  obtain ⟨h_amt_v, h_req_v, h_membership⟩ := h_valid
  -- Apply Legit.claim with `m := ci.l1_msg`, `secret := secret`. The
  -- constructor's premises:
  --   h_msg     := h_l1_msg
  --   h_amt     := ci.l1_msg.amount = ci.amount = n.amount  (h_amt_v.trans h_amt.symm)
  --   h_null    := h_null with `ci.required_nullifier` rewritten via h_req_v
  --   h_stealth := h_stealth
  --   h_claim   := ⟨ci, ...⟩
  refine Legit.claim s n ci.l1_msg secret h_l1_msg ?_ ?_ h_stealth ?_
  · exact h_amt_v.trans h_amt.symm
  · rw [← h_req_v]; exact h_null
  · exact ⟨ci, ⟨h_amt_v, h_req_v, h_membership⟩, rfl, h_req_v, h_amt.symm,
           h_in_req, h_in_tee⟩

/-- L1b (spend inductive step).

    A successful `e_sign_note` over inputs that are `Legit` at an
    ancestor `s' ⊑ s` makes every output note bound in the
    operation's signature `Legit s n`. Discharges by applying the
    `Legit.spend` constructor: `EnclaveSpendValid s sp` is the witness,
    inputs' `Legit s'` witnesses transit via `Legit.monotone`, and the
    caller supplies the bound-in-tee_notes / required_nullifiers
    facts. The deposits list is empty in this base form — multicalls
    that combine claim + transfer extend `deposits` analogously. -/
theorem L1b_spend_legit :
    ∀ (s s' : GlobalState) (sp : SpendInputs) (σ : GrumpkinSig),
      s' ⊑ s →
      spec_e_sign_note s sp = some σ →
      sp.input_notes ≠ [] →
      (∀ n' ∈ sp.input_notes, Legit s' n') →
      (∀ n' ∈ sp.input_notes,
          s.l2.nullifiers (nullifier_of_note n') = true) →
      ∀ (n : AssertedNote),
        (∀ n' ∈ sp.input_notes,
            nullifier_of_note n' ∈
              (tee_signed_data_for_note n).required_nullifiers) →
        silo n ∈ (tee_signed_data_for_note n).tee_notes →
        Legit s n := by
  intro s s' sp σ h_anc h_sign h_ne h_inputs_legit h_inputs_nulled n
        h_inputs_nbind h_silo
  -- Extract EnclaveSpendValid s sp from spec_e_sign_note's `some` output.
  have h_valid : EnclaveSpendValid s sp := by
    unfold spec_e_sign_note at h_sign
    by_cases h : EnclaveSpendValid s sp
    · exact h
    · simp [h] at h_sign
  -- Apply Legit.spend with deposits = []. The deposit-side conjuncts
  -- (h_deposits_l1, h_deposits_nulled, and the deposit-nullifier
  -- binding inside h_sig) are vacuously true over the empty list.
  refine Legit.spend s s' h_anc n sp.input_notes [] h_ne h_inputs_legit
    h_inputs_nulled ?_ ?_ ?_
  · intro d hd; cases hd
  · intro d hd; cases hd
  · refine ⟨sp, rfl, h_valid, h_inputs_nbind, ?_, h_silo⟩
    intro d hd; cases hd

------------------------------------------------------------------------------
-- ## §9 L5 — cosig ⇒ LegitExit (TODO Step 3)
--
-- L5 is the bridge from "successful `T_l1withdraw` step" to "`LegitExit`
-- chain exists". The proof has three structural pieces:
--
--   (A) **Schnorr-preimage extraction.** From `EnclaveFinalValid s ctx`
--       (a premise of `Step.l1withdraw`), unfold `tee_sign_exit_chained_ok`
--       to recover the canonical `TeeSignedData{EXIT, …}` preimage's
--       fields `(token, req_nulls, tee_notes, exits)`. By Step-2's
--       expansion this is direct unfolding; Schnorr unforgeability +
--       Poseidon2 collision-freeness then pin them as the *unique*
--       fields the secret key paired to `ctx.exit_metadata_signer`
--       could have signed.
--
--   (B) **ECDSA-signer extraction.** From `verify_ecdsa ctx.signer_addr
--       (exit_final_digest …) ctx.ecdsa_sig`, conclude via
--       `ecdsa_unforgeable` (A1e) that some secp256k1 secret key whose
--       address is `ctx.signer_addr` produced the signature, and
--       `ecrecover` of the digest returns `ctx.signer_addr`. (The
--       sha256-collision-resistance binding from `ExitFinalDigest` to
--       `(archive_root, withdrawal_digest, message_hash)` is then a
--       single `sha256_collision_free` step at use-site — folded into
--       the bigger Step-6 trace bookkeeping.)
--
--   (C) **`LegitExit` assembly.** Given the operation context `op` (its
--       existence is what (A) provides up to the existential), input
--       and co-output legitimacy at some operation state `s_op`,
--       nullifier emissions in the post-step state, conservation, the
--       Step-1 `EnclaveExitValid s_op op exit σ` witness, and the
--       canonical-hash binding `exit.message_hash =
--       canonical_exit_hash exit.recipient exit.amount`, apply the
--       `LegitExit.exit` constructor.
--
-- L5 is **not** standalone: parts (A) and (B) are pure extractions out
-- of `EnclaveFinalValid`, but (C) requires *input legitimacy* at the
-- operation state (`Legit s_op n'` for each input note), which only
-- the §8 trace induction (TODO Step 6) can supply — by the IH, every
-- note ever created in the trace was made `Legit` at its creation
-- state, and `Legit.monotone` lifts that to the operation state.
--
-- We therefore expose L5 as a *conditional* lemma `L5_l1withdraw_legit_exit`
-- that takes the trace-IH-provided witnesses as hypotheses (input
-- legitimacy, co-output legitimacy, L2-state emissions, conservation,
-- canonical-hash binding, and the operation-context object itself).
-- Step 6 discharges those hypotheses by induction on `WellFormedTrace`,
-- via additional model expansion (the burn tx's `tx_effects` carry
-- `oxideTeeRequiredNullifiers` / `oxideTeeNotes` / `oxideTeeMetadata`
-- / `oxideTeeExitMessageHashes` private logs from which the operation
-- context's input notes / created notes / deposits are recovered;
-- FORMAL_SPEC §11). That model expansion is out of Step 3's scope.
--
-- DESIGN.md:244 / FORMAL_SPEC §6 lines 297-310 are the spec source for
-- the chained-cosig + ECDSA chain that L5 unwinds.
------------------------------------------------------------------------------

/-- (A) **Schnorr-preimage extraction.** `EnclaveFinalValid` carries a
    `tee_sign_exit_chained_ok` conjunct; by Step-2's expansion this
    unfolds to an existential over the canonical EXIT-domain preimage's
    per-operation fields. Direct projection — no axiom invoked. -/
theorem EnclaveFinalValid.exit_chained_preimage
    (s : GlobalState) (ctx : FinalCtx)
    (h : EnclaveFinalValid s ctx) :
    ∃ (token : Field) (req_nulls : List Nullifier)
      (tee_notes : List Field) (exits : List Hash),
      tee_sign_exit_ok ctx.exit_metadata_anchor token ctx.exit_message_hash
                       req_nulls tee_notes exits ctx.exit_metadata_signer
                       ctx.exit_sig := by
  obtain ⟨_h_proven, _h_arch, h_chained, _h_pk, _h_ecdsa, _h_bindings⟩ := h
  -- `tee_sign_exit_chained_ok` *is* this existential (Step 2 def).
  exact h_chained

/-- (B) **ECDSA-signer extraction.** `EnclaveFinalValid` carries
    `verify_ecdsa ctx.signer_addr (exit_final_digest …) ctx.ecdsa_sig`;
    `ecdsa_unforgeable` (A1e) is a biconditional, so the forward
    direction yields: there exists a secp256k1 secret key whose
    derived address is `ctx.signer_addr` and whose `ecrecover` over the
    digest returns `ctx.signer_addr`. -/
theorem EnclaveFinalValid.ecdsa_signer_recovered
    (s : GlobalState) (ctx : FinalCtx)
    (h : EnclaveFinalValid s ctx) :
    ∃ sk : Secp256k1Scalar,
      ecrecover (exit_final_digest ctx.archive_root
                                   (withdrawal_digest ctx.tx_hash
                                                      ctx.exit_message_hash)
                                   ctx.exit_message_hash)
                ctx.ecdsa_sig = ctx.signer_addr ∧
      derive_secp sk = ctx.signer_addr := by
  obtain ⟨_, _, _, _, h_ecdsa, _⟩ := h
  exact (ecdsa_unforgeable _ _ _).mp h_ecdsa

/-- (C) **`LegitExit` assembly.** Pure `LegitExit.exit` constructor
    application: given an operation context `op` plus input legitimacy
    (at `s_op`), co-output legitimacy (also at `s_op`), L2-state
    nullifier emissions / inbox-membership at `s_op`, conservation, the
    `EnclaveExitValid s_op op exit σ` witness, and the canonical-hash
    binding `exit.message_hash = canonical_exit_hash exit.recipient
    exit.amount`, conclude `LegitExit s_op exit`.

    Reflexive ancestry (`s_op ⊑ s_op`) is used as the inner ancestor;
    `LegitExit.monotone` then lifts the conclusion to any later state
    `s ⊒ s_op` if needed by the caller. -/
theorem L5_assemble_legit_exit
    (s_op : GlobalState) (op : OperationContext) (exit : ExitMsg)
    (σ : GrumpkinSig)
    (h_in_exits : exit ∈ op.exits)
    (h_inputs_nonempty : op.spend.input_notes ≠ [])
    (h_inputs_legit : ∀ n' ∈ op.spend.input_notes, Legit s_op n')
    (h_created_legit : ∀ c ∈ op.created, Legit s_op c)
    (h_inputs_nulled :
        ∀ n' ∈ op.spend.input_notes,
          s_op.l2.nullifiers (nullifier_of_note n') = true)
    (h_deposits_l1 : ∀ d ∈ op.deposits, s_op.l2.l1_to_l2_msgs d.l1_msg = true)
    (h_deposits_nulled :
        ∀ d ∈ op.deposits,
          s_op.l2.nullifiers
            (nullifier_for_l1_msg d.l1_msg s_op.portal.l2_bridge) = true)
    (h_conservation :
        op.spend.input_notes.foldl (fun acc n => acc + n.amount) 0 +
          op.deposits.foldl (fun acc d => acc + d.amount) 0 =
          exit.amount + op.created.foldl (fun acc c => acc + c.amount) 0)
    (h_enclave_valid : EnclaveExitValid s_op op exit σ)
    (h_canonical : exit.message_hash =
                     canonical_exit_hash exit.recipient exit.amount) :
    LegitExit s_op exit :=
  LegitExit.exit s_op s_op (StateAncestor.refl s_op) exit op σ
    h_in_exits h_inputs_nonempty
    h_inputs_legit h_created_legit h_inputs_nulled
    h_deposits_l1 h_deposits_nulled h_conservation
    h_enclave_valid h_canonical

/-- (Milestone E) Extract the canonical-hash binding from a successful
    `T_l1withdraw` step. This discharges `LegitExit.exit`'s
    `h_canonical` premise structurally: the binding is enforced by
    the L1 portal's `withdraw` flow, captured as a constructor
    premise on `Step.l1withdraw`.

    Pattern positions in the case (11 names — first `s` is auto-
    pinned by unification with the goal's `Step s …`):
      ctx', exit', epoch', leafIdx' (4 explicit args, all unified
      with the goal), then the 7 premises in order: h_freeze,
      h_valid, h_eq, h_replay, h_outbox, h_amount, **h_canonical**. -/
theorem Step.l1withdraw_canonical_hash {s s' : GlobalState}
    {ctx : FinalCtx} {exit : ExitMsg} {epoch leafIdx : Nat}
    (h : Step s (Transition.T_l1withdraw ctx exit epoch leafIdx) s') :
    exit.message_hash = canonical_exit_hash exit.recipient exit.amount := by
  cases h with
  | l1withdraw _ _ _ _ _ _ _ _ _ _ h_canonical _ => exact h_canonical

/-- (Milestone E) Same canonical-hash extraction for `T_recover_msg`.
    The `withdrawPendingMessage` (post-freeze recovery) flow performs
    the identical content-hash recomputation as `withdraw`, so the
    binding holds for `Step.recover_msg` too.

    Pattern positions (13 names): ctx', exit', epoch', leafIdx',
    snap' (5 explicit), then 8 premises: h_freeze, h_epoch,
    h_archive, h_valid, h_eq, h_outbox, h_amount, **h_canonical**. -/
theorem Step.recover_msg_canonical_hash {s s' : GlobalState}
    {ctx : FinalCtx} {exit : ExitMsg} {epoch leafIdx : Nat}
    (h : Step s (Transition.T_recover_msg ctx exit epoch leafIdx) s') :
    exit.message_hash = canonical_exit_hash exit.recipient exit.amount := by
  cases h with
  | recover_msg _ _ _ _ _ _ _ _ _ _ _ _ h_canonical _ => exact h_canonical

/-- L5 (cosig ⇒ `LegitExit`) — main conditional theorem.

    A successful `T_l1withdraw` step at state `s_pre` with cosig context
    `ctx`, plus the trace-IH-provided witnesses for the operation
    context (`op`), the operation state (`s_op ⊑ s`), the input/co-output
    legitimacy at `s_op`, the L2-state emissions at `s_op`, conservation,
    and the operation-level `EnclaveExitValid`, produces a
    `LegitExit s_op exit` chain whose amount and recipient match the
    release event extracted from this step.

    The match is definitional: `releaseOf (T_l1withdraw ctx exit epoch
    leafIdx) = some {recipient := exit.recipient, amount := exit.amount,
    …}`, so `exit.recipient` and `exit.amount` *are* the release
    event's recipient and amount. (The TODO's "`e.recipient =
    ctx.signer_addr`" is a typo — the released-to address is
    `exit.recipient` (the user's L1 address recovered from the L2→L1
    message preimage), not `ctx.signer_addr` (the TEE's L1 address that
    co-signs `ExitFinalDigest`).)

    The `Step` premise carries the **canonical-hash binding**
    structurally (Milestone E): the L1 portal enforces
    `exit.message_hash = canonical_exit_hash exit.recipient
    exit.amount` via its `withdraw` flow, recovered here via
    `Step.l1withdraw_canonical_hash`. Hence `h_canonical` is no
    longer a free input — it is *discharged* by the Step premise. -/
theorem L5_l1withdraw_legit_exit
    (s_pre s : GlobalState) (ctx : FinalCtx) (exit : ExitMsg)
    (epoch leafIdx : Nat) (op : OperationContext) (s_op : GlobalState)
    (σ : GrumpkinSig)
    (h_step : Step s_pre (Transition.T_l1withdraw ctx exit epoch leafIdx) s)
    (h_anc : s_op ⊑ s)
    (h_in_exits : exit ∈ op.exits)
    (h_inputs_nonempty : op.spend.input_notes ≠ [])
    (h_inputs_legit : ∀ n' ∈ op.spend.input_notes, Legit s_op n')
    (h_created_legit : ∀ c ∈ op.created, Legit s_op c)
    (h_inputs_nulled :
        ∀ n' ∈ op.spend.input_notes,
          s_op.l2.nullifiers (nullifier_of_note n') = true)
    (h_deposits_l1 : ∀ d ∈ op.deposits, s_op.l2.l1_to_l2_msgs d.l1_msg = true)
    (h_deposits_nulled :
        ∀ d ∈ op.deposits,
          s_op.l2.nullifiers
            (nullifier_for_l1_msg d.l1_msg s_op.portal.l2_bridge) = true)
    (h_conservation :
        op.spend.input_notes.foldl (fun acc n => acc + n.amount) 0 +
          op.deposits.foldl (fun acc d => acc + d.amount) 0 =
          exit.amount + op.created.foldl (fun acc c => acc + c.amount) 0)
    (h_enclave_valid : EnclaveExitValid s_op op exit σ) :
    s_op ⊑ s ∧
      LegitExit s_op exit ∧
      (releaseOf (Transition.T_l1withdraw ctx exit epoch leafIdx)
        = some { path := ReleasePath.l1withdraw,
                 recipient := exit.recipient,
                 amount := exit.amount,
                 identifier := ReleaseIdentifier.byDigest
                   (exit_final_digest ctx.archive_root
                      (withdrawal_digest ctx.tx_hash exit.message_hash)
                      exit.message_hash) }) := by
  -- Milestone E: discharge `h_canonical` from the Step premise.
  have h_canonical := Step.l1withdraw_canonical_hash h_step
  refine ⟨h_anc, ?_, ?_⟩
  · exact L5_assemble_legit_exit s_op op exit σ h_in_exits h_inputs_nonempty
            h_inputs_legit h_created_legit h_inputs_nulled
            h_deposits_l1 h_deposits_nulled h_conservation
            h_enclave_valid h_canonical
  · -- `releaseOf` is definitional on `T_l1withdraw`.
    rfl

/-- **L6 (recover_msg legitimacy)** — mirrors `L5_l1withdraw_legit_exit`,
    just at `s_pre_freeze` instead of at the post-step state. (Defined
    here, after L5, because it depends on `L5_assemble_legit_exit`.)

    The TEE EXIT-Schnorr cosig flow is shared between `T_l1withdraw`
    (pre-freeze) and `T_recover_msg` (post-freeze, reading the same
    `EnclaveFinalValid` from the chained Schnorr at `snap.archive_root`).
    The L2 burn tx that produced the outbox message ran *before* the
    freeze, so its source-note nullifiers are emitted in
    `s_pre_freeze.l2.nullifiers` (the frozen L2 state). The LegitExit
    chain is anchored at `s_pre_freeze` accordingly.

    **Conditional** on the trace-IH-supplied witnesses (operation
    context, input/co-output legitimacy at `s_pre_freeze`, L2-state
    emissions at `s_pre_freeze`, conservation, `EnclaveExitValid` at
    `s_pre_freeze`) — same shape as `L5_l1withdraw_legit_exit`.
    Step 6's trace induction supplies these by IH.

    The canonical-hash binding `exit.message_hash = canonical_exit_hash
    exit.recipient exit.amount` is **discharged** by the Step premise
    (Milestone E) via `Step.recover_msg_canonical_hash`, so it is no
    longer a free input here. -/
theorem recover_msg_legitimacy
    (s_pre s : GlobalState) (ctx : FinalCtx) (exit : ExitMsg)
    (epoch leafIdx : Nat) (op : OperationContext) (s_pre_freeze : GlobalState)
    (σ : GrumpkinSig)
    (h_step : Step s_pre (Transition.T_recover_msg ctx exit epoch leafIdx) s)
    (h_anc : s_pre_freeze ⊑ s)
    (h_in_exits : exit ∈ op.exits)
    (h_inputs_nonempty : op.spend.input_notes ≠ [])
    (h_inputs_legit : ∀ n' ∈ op.spend.input_notes, Legit s_pre_freeze n')
    (h_created_legit : ∀ c ∈ op.created, Legit s_pre_freeze c)
    (h_inputs_nulled :
        ∀ n' ∈ op.spend.input_notes,
          s_pre_freeze.l2.nullifiers (nullifier_of_note n') = true)
    (h_deposits_l1 :
        ∀ d ∈ op.deposits, s_pre_freeze.l2.l1_to_l2_msgs d.l1_msg = true)
    (h_deposits_nulled :
        ∀ d ∈ op.deposits,
          s_pre_freeze.l2.nullifiers
            (nullifier_for_l1_msg d.l1_msg s_pre_freeze.portal.l2_bridge) = true)
    (h_conservation :
        op.spend.input_notes.foldl (fun acc n => acc + n.amount) 0 +
          op.deposits.foldl (fun acc d => acc + d.amount) 0 =
          exit.amount + op.created.foldl (fun acc c => acc + c.amount) 0)
    (h_enclave_valid : EnclaveExitValid s_pre_freeze op exit σ) :
    s_pre_freeze ⊑ s ∧
      LegitExit s_pre_freeze exit ∧
      releaseOf (Transition.T_recover_msg ctx exit epoch leafIdx) =
        some { path := ReleasePath.recover_msg,
               recipient := exit.recipient,
               amount := exit.amount,
               identifier := ReleaseIdentifier.byOutbox epoch leafIdx } := by
  -- Milestone E: discharge `h_canonical` from the Step premise.
  have h_canonical := Step.recover_msg_canonical_hash h_step
  refine ⟨h_anc, ?_, ?_⟩
  · exact L5_assemble_legit_exit s_pre_freeze op exit σ h_in_exits h_inputs_nonempty
            h_inputs_legit h_created_legit h_inputs_nulled
            h_deposits_l1 h_deposits_nulled h_conservation
            h_enclave_valid h_canonical
  · rfl

------------------------------------------------------------------------------
-- ## Milestone B — Burn-tx witness for the chained cosig
--
-- Goal: From `EnclaveFinalValid s ctx`, name a `TxHash txh` whose
-- `s.l2.tx_effects txh` carries DA logs matching the chained Schnorr's
-- existential witnesses (token / req_nulls / tee_notes / exits).
--
-- The chained Schnorr existentially commits to `(token, req_nulls,
-- tee_notes, exits)`. By poseidon2 collision-freeness (A2) plus
-- `grumpkin_schnorr_unforgeable` (A1g), these are uniquely determined
-- by `(metadata_anchor, h_exit, signer, sig)`. The cosig's
-- `metadata_anchor` is in the archive at `archive_root` (via
-- `archive_contains_block`), pinning the operation context to a
-- specific archive position. The TEE's discipline (§6 `EnclaveExitValid`
-- + `EnclaveSpendValid`) only issues such a cosig after running
-- validation against the operation context's burn tx, so the burn
-- tx's `oxideTeeMetadata` / `oxideTeeRequiredNullifiers` /
-- `oxideTeeNotes` / `oxideTeeExitMessageHashes` private logs match
-- the canonical preimage exactly. Committee correctness (C1)–(C5)
-- ensures `kpi → tx_effects` populates these logs faithfully.
--
-- We Skolemize this chain into a single axiom
-- `chained_cosig_burn_tx_witness` rather than expanding the archive
-- model to track block→tx_hashes mappings. Skolem keeps the model
-- compact at the cost of one new axiom that bundles committee
-- correctness with TEE discipline; structural expansion (TODO's
-- alternative) would discharge it from `committee_*` rules but
-- requires modelling per-block tx-list structure (3-5 days vs. 1-2
-- for Skolem, per `formal/TODO.md`).
--
-- ## Adversarial check (TODO.md: cosig-tx ambiguity)
--
-- The axiom gives **existence** of a burn-tx witness, not uniqueness.
-- Could one chained cosig satisfy two distinct burn txs?
--
-- The two txs would share `tee_required_nullifiers`, `tee_notes`,
-- `tee_exit_message_hashes`, and `tee_metadata` (all pinned by the
-- cosig's preimage via A1g + A2). Distinct txs sharing the same
-- `tee_metadata` log is benign per se — the axiom does not constrain
-- *which* of them is named, but Milestones C / G use the witness to
-- recover the operation context, and uniqueness matters for §8's
-- φ injection.
--
-- Uniqueness reduces to:
--   (i)  the burn tx's `tee_required_nullifiers ⊆ tx.nullifiers`
--        (an implementation invariant enforced by
--        `noir-projects/asserted_token_contract/src/validation.nr::
--         validate_required_nullifiers`); and
--   (ii) `req_nulls ≠ []` for the operation in question.
-- Combined with `committee_nullifier_uniqueness` (C1), (i) + (ii)
-- imply two distinct txs cannot share a non-empty `tee_required_
-- nullifiers` log — the cosig uniquely pins the burn tx.
--
-- **Spec gap (flagged for Milestone G):** the spec does *not*
-- currently encode invariant (i). `has_log_required_nullifiers`
-- (Milestone A) only states `tx.tee_required_nullifiers = rs`, not
-- `rs ⊆ tx.nullifiers`. Milestone G's pairwise-distinctness proof
-- will need to either:
--   * add an axiom `required_nullifiers_in_nullifiers : ∀ tx ν,
--     ν ∈ tx.tee_required_nullifiers → ν ∈ tx.nullifiers` (cheap
--     Skolem, mirrors `validate_required_nullifiers`); or
--   * expand `EnclaveExitValid` / `EnclaveSpendValid` to require
--     this for the burn tx's creation effects (more structural).
-- This is **not** load-bearing for Milestone B — existence suffices
-- for the burn-tx-witness extraction. Marking the gap so it doesn't
-- silently propagate.
------------------------------------------------------------------------------

/-- **Milestone B axiom — burn-tx witness for a chained Schnorr cosig.**

    Ties a successful chained Schnorr cosig at `(metadata_anchor, h_exit,
    signer, sig)` to a concrete `TxHash txh` whose committee-derived
    `tx_effects` carry the matching DA logs.

    *Premises:*

      1. `l2.proven_archive archive_root = true` — the cosig is anchored
         at a real archive root, not a forgery.
      2. `archive_contains_block metadata_anchor archive_root` — the
         Step-1 enclave's metadata anchor was a block in that archive.
      3. `tee_sign_exit_ok metadata_anchor token h_exit req_nulls
          tee_notes exits signer sig` — the chained Schnorr verifies
         for these existential witnesses.

    *Conclusion:* there exists `txh : TxHash` such that the four
    `oxideTee*` private logs of `l2.tx_effects txh` match the cosig's
    existential witnesses field-by-field:

      * `tee_metadata = some (signer.1, signer.2, metadata_anchor)`
      * `tee_required_nullifiers = req_nulls`
      * `tee_notes = tee_notes`
      * `tee_exit_message_hashes = exits`

    *Justification:*

      - **A1g** (`grumpkin_schnorr_unforgeable`) — the cosig was
        produced by the Grumpkin secret key paired to `signer`. Under
        §0's TEE security assumption, that key never leaves the
        enclave; so the cosig was issued by the TEE under §6
        `EnclaveExitValid` discipline.
      - **§6 `EnclaveExitValid` + `EnclaveSpendValid`** — the TEE only
        signs after asserting that the burn tx's `tee_*` private logs
        match the canonical EXIT-domain preimage's per-operation
        fields. In particular, `has_log_metadata` /
        `has_log_required_nullifiers` / `has_log_tee_notes` /
        `has_log_exit_message_hashes` (§6 atoms, Milestone A) bind
        each existential witness to the burn tx's published log.
      - **A2** (`poseidon2_collision_free`) — the existential
        witnesses `(token, req_nulls, tee_notes, exits)` are uniquely
        determined by `(metadata_anchor, h_exit, signer, sig)`. The
        TEE could not have signed an alternative preimage whose
        Poseidon2 serialization collides.
      - **Committee correctness (C1)–(C5), §2** — `kpi → tx_effects`
        is derived faithfully by the committee. The burn tx's
        `private_logs` are committed verbatim into `TxEffects` after
        `find_tagged_da_component` runs (FORMAL_SPEC §11). Any block
        in the archive carries the committee-derived `tx_effects` for
        each of its txs.
      - **Archive monotonicity (A4)** — once a block is in the
        archive, it stays. The metadata anchor is in `l2`'s archive
        (premise 2), so the burn tx that emitted the matching log
        is in `l2.tx_effects`.

    *Discharging the axiom (future work):* expanding the archive
    model to track per-block `tx_hashes : List TxHash` plus a
    structural block→txs lookup would let us derive this from
    `committee_*` rules + (A4). Out of scope for Milestone B (per
    `formal/TODO.md`'s "Skolem vs. structural" decision point). -/
axiom chained_cosig_burn_tx_witness :
  ∀ (l2 : L2Trusted) (archive_root : MRoot)
    (metadata_anchor : BlockHash) (signer : Field × Field)
    (h_exit : Hash) (sig : GrumpkinSig) (token : Field)
    (req_nulls : List Nullifier) (tee_notes : List Field)
    (exits : List Hash),
    l2.proven_archive archive_root = true →
    archive_contains_block metadata_anchor archive_root →
    tee_sign_exit_ok metadata_anchor token h_exit
                     req_nulls tee_notes exits signer sig →
    ∃ txh : TxHash,
      (l2.tx_effects txh).tee_metadata =
        some (signer.1, signer.2, metadata_anchor) ∧
      (l2.tx_effects txh).tee_required_nullifiers = req_nulls ∧
      (l2.tx_effects txh).tee_notes = tee_notes ∧
      (l2.tx_effects txh).tee_exit_message_hashes = exits

/-- **Milestone B theorem — `EnclaveFinalValid` ⇒ burn-tx witness.**

    Strengthens `EnclaveFinalValid.exit_chained_preimage` (which only
    extracts the chained Schnorr's existential witnesses) by additionally
    naming the burn `TxHash` whose committee-derived effects carry the
    matching DA logs. Composition: unfold `tee_sign_exit_chained_ok` to
    pull out the existential `(token, req_nulls, tee_notes, exits)`
    witnessing `tee_sign_exit_ok`, then invoke the
    `chained_cosig_burn_tx_witness` Skolemization.

    The output existential is structured so the named `txh` ranges
    over **the same** `(token, req_nulls, tee_notes, exits)` whose
    `tee_sign_exit_ok` premise the axiom consumed — the conjunction
    binds the witnesses field-by-field.

    Used by Milestone C (operation-context recovery): given the
    burn-tx witness, walk the trace backward through
    `tee_required_nullifiers` to recover input notes, and read off
    `tee_notes` + `tee_exit_message_hashes` to recover created notes
    and exits. -/
theorem EnclaveFinalValid.burn_tx_witness
    (s : GlobalState) (ctx : FinalCtx)
    (h : EnclaveFinalValid s ctx) :
    ∃ (txh : TxHash) (token : Field) (req_nulls : List Nullifier)
      (tee_notes : List Field) (exits : List Hash),
      tee_sign_exit_ok ctx.exit_metadata_anchor token ctx.exit_message_hash
                       req_nulls tee_notes exits ctx.exit_metadata_signer
                       ctx.exit_sig ∧
      (s.l2.tx_effects txh).tee_metadata =
        some (ctx.exit_metadata_signer.1, ctx.exit_metadata_signer.2,
              ctx.exit_metadata_anchor) ∧
      (s.l2.tx_effects txh).tee_required_nullifiers = req_nulls ∧
      (s.l2.tx_effects txh).tee_notes = tee_notes ∧
      (s.l2.tx_effects txh).tee_exit_message_hashes = exits := by
  obtain ⟨h_proven, h_archive, h_chained, _h_pk, _h_ecdsa, _h_bindings⟩ := h
  -- `tee_sign_exit_chained_ok` unfolds to the existential (Step 2 def).
  obtain ⟨token, req_nulls, tee_notes, exits, h_schnorr⟩ := h_chained
  -- Apply Milestone B's Skolemization axiom.
  obtain ⟨txh, h_meta, h_req, h_notes, h_exits⟩ :=
    chained_cosig_burn_tx_witness s.l2 ctx.archive_root
      ctx.exit_metadata_anchor ctx.exit_metadata_signer
      ctx.exit_message_hash ctx.exit_sig
      token req_nulls tee_notes exits
      h_proven h_archive h_schnorr
  exact ⟨txh, token, req_nulls, tee_notes, exits,
         h_schnorr, h_meta, h_req, h_notes, h_exits⟩

------------------------------------------------------------------------------
-- ## Milestone C — Operation-context recovery from a Schnorr cosig
--
-- Goal: From a verified `tee_sign_exit_ok` cosig (the Step-2 unfold of
-- `tee_sign_exit_chained_ok`), name an `OperationContext op` whose
-- structural projections match the cosig's preimage:
--
--   * `op.signer = signer`
--   * `op.spend.anchor = anchor`
--   * `op.spend.input_notes.map nullifier_of_note ++
--      op.deposits.map ClaimInputs.required_nullifier = req_nulls`
--   * `op.created.map silo = tee_notes`
--   * `op.exits.map ExitMsg.message_hash = exits`
--
-- Composed with Milestone B's `EnclaveFinalValid.burn_tx_witness`,
-- this gives a single existential `EnclaveFinalValid.operation_context`
-- that names both a burn `TxHash` and an `OperationContext` with
-- matching tee_* logs / op-projections — the input to Milestones D
-- (LegitTrace), E (canonical-exit-hash binding), and H (injection
-- composition).
--
-- ## Why a Skolem axiom (and not a constructive recovery)
--
-- The TODO sketches three constructive helpers (`recover_input_notes`,
-- `recover_created_notes`, `recover_exits`). Two of them — input-note
-- and created-note recovery — would require an *inverse* of
-- `nullifier_of_note` and `silo`, which are opaque hashes. Without
-- the Milestone D note-ledger inductive (which threads "every silo'd
-- hash in `tee_notes` is the silo of *some* `Legit s_next` note"
-- through `WellFormedTrace`), the inverses don't exist constructively.
--
-- Skolem path: `op_context_from_cosig` axiomatically delivers an `op`
-- with matching projections. Justification:
--
--   - **A1g** (`grumpkin_schnorr_unforgeable`): the cosig was issued
--     by the TEE secret key paired to `signer`. Under §0's TEE
--     security assumption, the TEE only signs after running §6
--     `EnclaveExitValid` against an explicit `OperationContext`.
--   - **A2** (`poseidon2_collision_free`): the canonical EXIT-domain
--     preimage is uniquely determined (modulo equivalent operation
--     contexts that produce identical projections). The TEE could
--     not have signed a different preimage that collides.
--   - **§6 `EnclaveExitValid`**: the TEE pins
--     `tee_sign_exit_ok op.spend.anchor s.portal.l2_bridge
--                       exit.message_hash
--                       (op.spend.input_notes.map nullifier_of_note ++
--                          op.deposits.map ClaimInputs.required_nullifier)
--                       (op.created.map silo)
--                       (op.exits.map ExitMsg.message_hash) op.signer
--                       exit_sig`,
--     so the cosig's parameters *are* the operation context's
--     projections by definition.
--
-- Discharging the axiom (future work): once Milestone D's `LegitTrace`
-- threads the note-ledger inverse through `WellFormedTrace`, plus
-- structural model of `op.spend.creation_effects` and
-- `op.exits` reconstruction from `tx_effects.l2_to_l1_msgs`, the
-- existential becomes constructive. The axiom would then reduce to
-- packaging up the structurally-recovered fields. Out of scope for
-- C; tracked as Milestone D + E discharge work.
--
-- ## Adversarial check (TODO.md): operation-context ambiguity
--
-- The axiom delivers **existence** of an operation context, not
-- uniqueness. Could two distinct `op₁`, `op₂` produce the same cosig?
--
-- Sources of ambiguity:
--
--   1. **Partition shift**: `req_nulls = inputs ++ deposits` could be
--      partitioned differently. If `op₁` has `inputs = [n₁, n₂]` and
--      `deposits = [d₁]`, while `op₂` has `inputs = [n₁]` and
--      `deposits = [d', d₁]` where `d'.required_nullifier =
--      nullifier_of_note n₂`, both produce the same `req_nulls` list.
--      Value conservation pins `d'.amount = n₂.amount`. Both ops
--      would be structurally valid; the cosig cannot distinguish.
--
--   2. **Note collision**: `nullifier_of_note` is opaque (not
--      injective by definition). Two distinct notes `n ≠ n'` could
--      have `nullifier_of_note n = nullifier_of_note n'`. By
--      `committee_nullifier_uniqueness` (C1), at most one of them
--      can be committed via `s.l2.nullifiers`; but the axiom doesn't
--      require commitment, so ambiguity persists structurally.
--
--   3. **Silo collision**: same story for `silo`.
--
-- For Milestone H's φ injection, the ambiguity is **benign**: each
-- release event extracts *some* `op` (whichever the existential
-- picks), and the `LegitExit` chain built from that `op` is genuine
-- (ties back to honest deposits via Milestone D's IH). Distinct
-- release events have distinct cosigs (by L8a/L8b/L6a + the cosig's
-- archive-root binding), so distinct existential extractions don't
-- collide as φ-images.
--
-- Not a soundness concern; flagged here so consumers don't depend
-- on uniqueness.
------------------------------------------------------------------------------

/-- **Milestone C axiom — operation-context recovery from a verified
    Schnorr cosig.**

    Given a successful `tee_sign_exit_ok` cosig at `(anchor, token,
    h_exit, req_nulls, tee_notes, exits, signer, sig)`, produce an
    `OperationContext op` whose structural projections match the
    cosig's preimage. Skolemizes the TEE's `EnclaveExitValid`
    discipline.

    *Premise:* `tee_sign_exit_ok anchor token h_exit req_nulls tee_notes
    exits signer sig` — the cosig verifies via Grumpkin-Schnorr-Poseidon2
    over `canonicalExitTsd anchor token h_exit req_nulls tee_notes exits`.

    *Conclusion:* there exists `op : OperationContext` such that:
    - `op.signer = signer` (TEE Grumpkin pubkey),
    - `op.spend.anchor = anchor` (operation anchor block),
    - `op.spend.input_notes.map nullifier_of_note ++
        op.deposits.map ClaimInputs.required_nullifier = req_nulls`
      (concatenated nullifier projection equals the preimage's
      `required_nullifiers` field, in order),
    - `op.created.map silo = tee_notes` (silo'd hashes of created
      notes equal the preimage's `tee_notes`, in order),
    - `op.exits.map ExitMsg.message_hash = exits` (exit-message
      hashes equal the preimage's `exit_message_hashes`, in order).

    The `token` parameter is **not** projected onto `op` — the spec
    pins it as `s.portal.l2_bridge` at sign time (a one-shot init
    field; same byte-for-byte at every later state via `⊑`). The
    axiom carries it through as a witness so callers can chain to
    a state-coupling lemma if needed (Milestone E, F, G).

    *Justification:* see the section comment above (A1g + A2 +
    §6 `EnclaveExitValid` + committee correctness).

    *Note on `op.spend.creation_effects` / `op.deposits[*].l1_msg`
    / `op.exit_sigs`:* the axiom does not constrain these fields —
    they're implicit in the operation context but not pinned by the
    cosig's preimage. Downstream lemmas (Milestone D for
    `creation_effects` legitimacy; Milestone E for `op.exits`
    recipient/amount via `l2_to_l1_msgs`) refine the existential
    when they need these fields. -/
axiom op_context_from_cosig :
  ∀ (anchor : BlockHash) (token : Field) (h_exit : Hash)
    (req_nulls : List Nullifier) (tee_notes : List Field)
    (exits : List Hash) (signer : Field × Field) (sig : GrumpkinSig),
    tee_sign_exit_ok anchor token h_exit req_nulls tee_notes exits signer sig →
    ∃ op : OperationContext,
      op.signer = signer ∧
      op.spend.anchor = anchor ∧
      op.spend.input_notes.map nullifier_of_note ++
        op.deposits.map ClaimInputs.required_nullifier = req_nulls ∧
      op.created.map silo = tee_notes ∧
      op.exits.map ExitMsg.message_hash = exits

/-- **Milestone C theorem — `EnclaveFinalValid` ⇒ operation-context
    + burn-tx witness.**

    Composes Milestone B (`EnclaveFinalValid.burn_tx_witness`) with
    Milestone C's Skolem axiom (`op_context_from_cosig`) to produce a
    single existential naming both a burn `TxHash` and an
    `OperationContext`, with all four `tee_*` logs of the burn tx
    aligned with the operation context's structural projections, and
    the `signer` / `anchor` fields pinned to the cosig's
    `FinalCtx` arguments.

    *Output structure* (8 conjuncts):

      1. `(s.l2.tx_effects txh).tee_metadata = some (signer.1, signer.2,
          metadata_anchor)` — the metadata log identifies the cosig.
      2. `op.signer = ctx.exit_metadata_signer` — the op's signer
         equals the cosig's signer.
      3. `op.spend.anchor = ctx.exit_metadata_anchor` — the op's
         anchor equals the cosig's metadata anchor.
      4. `(s.l2.tx_effects txh).tee_required_nullifiers =
          op.spend.input_notes.map nullifier_of_note ++
          op.deposits.map ClaimInputs.required_nullifier` — the
         required-nullifier log equals the op's nullifier projection.
      5. `(s.l2.tx_effects txh).tee_notes = op.created.map silo` —
         the tee-notes log equals the op's silo'd-created projection.
      6. `(s.l2.tx_effects txh).tee_exit_message_hashes =
          op.exits.map ExitMsg.message_hash` — the exit-message-hash
         log equals the op's exit-hash projection.

    Used by Milestone D (LegitTrace) to thread per-input-note
    legitimacy through the trace, by Milestone E (canonical-exit-hash
    binding) to recover `(recipient, amount)` for each exit, and by
    Milestone H (composition) to extend the φ injection at each
    release step. -/
theorem EnclaveFinalValid.operation_context
    (s : GlobalState) (ctx : FinalCtx)
    (h : EnclaveFinalValid s ctx) :
    ∃ (op : OperationContext) (txh : TxHash),
      (s.l2.tx_effects txh).tee_metadata =
        some (ctx.exit_metadata_signer.1, ctx.exit_metadata_signer.2,
              ctx.exit_metadata_anchor) ∧
      op.signer = ctx.exit_metadata_signer ∧
      op.spend.anchor = ctx.exit_metadata_anchor ∧
      (s.l2.tx_effects txh).tee_required_nullifiers =
        op.spend.input_notes.map nullifier_of_note ++
          op.deposits.map ClaimInputs.required_nullifier ∧
      (s.l2.tx_effects txh).tee_notes = op.created.map silo ∧
      (s.l2.tx_effects txh).tee_exit_message_hashes =
        op.exits.map ExitMsg.message_hash := by
  -- Milestone B: burn tx + Schnorr existential witnesses.
  obtain ⟨txh, token, req_nulls, tee_notes, exits, h_schnorr,
          h_meta, h_req, h_notes, h_exits⟩ :=
    EnclaveFinalValid.burn_tx_witness s ctx h
  -- Milestone C: operation context from the verified cosig.
  obtain ⟨op, h_signer, h_anchor, h_in_dep, h_created, h_op_exits⟩ :=
    op_context_from_cosig ctx.exit_metadata_anchor token
      ctx.exit_message_hash req_nulls tee_notes exits
      ctx.exit_metadata_signer ctx.exit_sig h_schnorr
  -- Glue: each tx_effects-log equality threads through req_nulls /
  -- tee_notes / exits to the corresponding op projection.
  exact ⟨op, txh, h_meta, h_signer, h_anchor,
         h_req.trans h_in_dep.symm,
         h_notes.trans h_created.symm,
         h_exits.trans h_op_exits.symm⟩

------------------------------------------------------------------------------
-- ## Milestone D — Per-trace note-legitimacy invariant
--
-- Goal: strengthen `WellFormedTrace` (or, here, add a parallel
-- inductive `LegitTrace`) carrying the per-state property
--
--     ∀ txh : TxHash, ∀ silo_hash ∈ (s.l2.tx_effects txh).tee_notes,
--        ∃ n, silo n = silo_hash ∧ Legit s n.
--
-- I.e. every silo'd note hash that has ever been published as DA is
-- backed by a `Legit s` chain. We package this as
-- `NoteLegitInvariant : GlobalState → Prop` and have `LegitTrace`
-- carry it at every post-state.
--
-- ## Structure
--
-- The non-`T_l2_block` `Step` cases (deposit, l1withdraw, recover_msg,
-- recover_notes, freeze, register_pk) all leave `tx_effects`
-- *literally unchanged* (only `portal` and / or `l2.l1_to_l2_msgs`
-- evolve), so the invariant **transports automatically** via
-- `Legit.monotone` over `⊑`. We expose:
--
--   * `Step.ancestry`           — every honest step evolves along `⊑`;
--   * `Step.tx_effects_preserved` — every non-`T_l2_block` step
--     leaves `tx_effects` pointwise-unchanged;
--   * `NoteLegitInvariant.transport` — composes the two: invariant
--     persists across any state evolution along `⊑` that doesn't
--     change `tx_effects`.
--
-- The `T_l2_block` case is *the* substantive obligation: it's where
-- new `tx_effects` are introduced. The cleanest model would dispatch
-- on the tx kind (claim / transfer / multicall / burn) and apply
-- L1a (`L1a_claim_legit`) for claim arms, L1b (`L1b_spend_legit`)
-- for spend arms, with input legitimacy supplied by the trace IH.
-- Our spec model treats each L2 block as a monolithic `l2_after`
-- slice and does **not** structurally enumerate per-tx kinds — the
-- kind dispatch lives in the impl's `kpi → tx_effects` derivation
-- under committee correctness (C1)–(C5). We therefore expose
-- `LegitTrace.snoc`'s legitimacy premise as an **explicit
-- requirement** the trace builder must discharge for each block;
-- non-`T_l2_block` steps discharge it automatically via the
-- transport theorem.
--
-- This factoring is deliberate: the spec-level `LegitTrace` makes
-- the TEE-discipline assumption *visible* at every block, which is
-- exactly the place an adversary controlling the private kernels
-- could break legitimacy (see "Spend-arm legitimacy gap" in
-- `formal/TODO.md`'s adversarial section).
--
-- ## Adversarial check (TODO.md): spend-arm legitimacy gap
--
-- > if `T_l2_block` can produce a created note that doesn't satisfy
-- > `Legit` at the post-state, the trace can mint money out of thin
-- > air. Most likely surface for this would be the
-- > `add_approved_signer_unchecked` test escape (P-1) leaking into
-- > prod, but the formalization should also surface any subtler
-- > legitimacy hole.
--
-- The `LegitTrace` inductive *exposes* this gap — it forces the
-- trace builder to certify `NoteLegitInvariant s_next` at every
-- block. **The spec does not currently provide an axiom or theorem
-- of the form `WellFormedTrace τ → LegitTrace τ`** — we leave the
-- TEE-discipline assumption explicit. Two equivalent ways to close
-- this for the §8 injection theorem (Milestone H):
--
--   1. **Axiomatize**: add `axiom well_formed_implies_legit_trace :
--      ∀ τ, WellFormedTrace τ → LegitTrace τ`. This bundles the
--      per-tx case dispatch + L1a/L1b + committee correctness +
--      TEE discipline into one Skolem step.
--   2. **Take as a hypothesis**: have the §8 injection theorem
--      take `LegitTrace τ` as an additional hypothesis alongside
--      `WellFormedTrace τ`. The caller then has to discharge the
--      block-by-block premises.
--
-- We prefer (2) — it preserves the "explicit assumption" character
-- of the spec. P-1 (`add_approved_signer_unchecked`) is precisely
-- the implementation hole that would break (1)'s axiomatization
-- without making the breakage visible. With (2), if the impl has
-- a bug at a specific block, the trace builder cannot supply
-- `NoteLegitInvariant` at that block, and the proof obligation
-- *fails to compose* — the bug becomes visible to anyone trying
-- to prove the injection theorem against that trace.
--
-- ## Limits of `NoteLegitInvariant` for downstream
--
-- The invariant pins **created** notes (via `tee_notes` projection):
-- every silo'd hash → some `Legit` note. It does **not** directly
-- pin **input** notes consumed by a burn tx. To recover input-note
-- legitimacy, one needs:
--
--   1. The burn tx's `tee_required_nullifiers` (Milestone B/C).
--   2. The creation tx for each input note (the prior tx whose
--      `tee_notes` carried the input note's silo'd hash).
--   3. Reverse lookup `nullifier_of_note → AssertedNote` via the
--      `EnclaveSpendValid`-required `siloed_unique_match` per-note
--      check on the creation effects.
--   4. `silo` "effective injectivity" — typically derivable from
--      `committee_nullifier_uniqueness` (C1) on `unique_note_hash`
--      under the standard nonce derivation, but not currently
--      modelled at the spec level.
--
-- Items (3) and (4) are downstream work for Milestone H — they
-- require either new axioms (e.g. `silo_injective`) or structural
-- expansion of `EnclaveSpendValid`'s `siloed_unique_match` atom.
-- Milestone D delivers the **created-note** invariant; Milestone H
-- bridges from there to **input-note** legitimacy as needed.
------------------------------------------------------------------------------

/-- Per-state note-legitimacy invariant.

    For every `txh` and every silo'd hash in
    `(s.l2.tx_effects txh).tee_notes`, there exists an `AssertedNote n`
    such that `silo n = silo_hash` and `Legit s n`.

    Equivalently: every TEE-attested siloed note hash published as DA
    at any point in the rollup's history (from `s`'s vantage point) is
    backed by a `Legit` chain rooted in honest L1 deposits.

    "Vacuously true" for any `txh` whose `tx_effects txh` is the
    `Inhabited` default (empty `tee_notes`); only `txh`s actually
    committed by the rollup carry non-trivial obligations. -/
def NoteLegitInvariant (s : GlobalState) : Prop :=
  ∀ (txh : TxHash) (silo_hash : Field),
    silo_hash ∈ (s.l2.tx_effects txh).tee_notes →
    ∃ n : AssertedNote, silo n = silo_hash ∧ Legit s n

/-- `s ⊑ applyDeposit s m`. The post-state extends `l1_to_l2_msgs`
    by `m` and bumps `portal.locked` (which is not tracked by `⊑`);
    everything else in `StateAncestor`'s 8 conjuncts is unchanged. -/
private theorem applyDeposit_ancestor (s : GlobalState) (m : L1L2Msg) :
    s ⊑ applyDeposit s m := by
  refine ⟨List.prefix_rfl, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_⟩
  · intro r h; exact h
  · intro m' h
    show (if m' = m then true else s.l2.l1_to_l2_msgs m') = true
    by_cases heq : m' = m
    · rw [if_pos heq]
    · rw [if_neg heq]; exact h
  · intro ν h; exact h
  · intro a _; rfl
  · intro d h; exact h
  · intro ν h; exact h
  · intro p h; exact h
  · intro snap h; exact h
  · rfl

/-- `s ⊑ applyL1Withdraw s ctx exit epoch leafIdx`. The post-state
    only changes `portal.locked`, `portal.withdrawals_spent` (extended
    with `digest`), and `portal.consumed_outbox` (not tracked by `⊑`). -/
private theorem applyL1Withdraw_ancestor
    (s : GlobalState) (ctx : FinalCtx) (exit : ExitMsg)
    (epoch leafIdx : Nat) :
    s ⊑ applyL1Withdraw s ctx exit epoch leafIdx := by
  refine ⟨List.prefix_rfl, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_⟩
  · intro r h; exact h
  · intro m h; exact h
  · intro ν h; exact h
  · intro a _; rfl
  · intro d h
    show (if d = exit_final_digest ctx.archive_root
                (withdrawal_digest ctx.tx_hash exit.message_hash)
                exit.message_hash
          then true
          else s.portal.withdrawals_spent d) = true
    by_cases heq : d = exit_final_digest ctx.archive_root
                                          (withdrawal_digest ctx.tx_hash
                                                             exit.message_hash)
                                          exit.message_hash
    · rw [if_pos heq]
    · rw [if_neg heq]; exact h
  · intro ν h; exact h
  · -- consumed_outbox monotone: applyL1Withdraw extends with (epoch, leafIdx)
    intro p h
    show (if p = (epoch, leafIdx) then true else s.portal.consumed_outbox p) = true
    by_cases heq : p = (epoch, leafIdx)
    · rw [if_pos heq]
    · rw [if_neg heq]; exact h
  · intro snap h; exact h  -- applyL1Withdraw doesn't touch freeze
  · rfl

/-- `s ⊑ applyRecoverMsg s exit epoch leafIdx`. The post-state only
    changes `portal.locked` and `portal.consumed_outbox`, neither of
    which is tracked by `⊑`. -/
private theorem applyRecoverMsg_ancestor
    (s : GlobalState) (exit : ExitMsg) (epoch leafIdx : Nat) :
    s ⊑ applyRecoverMsg s exit epoch leafIdx := by
  refine ⟨List.prefix_rfl, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_⟩
  · intro r h; exact h
  · intro m h; exact h
  · intro ν h; exact h
  · intro a _; rfl
  · intro d h; exact h
  · intro ν h; exact h
  · -- consumed_outbox monotone: applyRecoverMsg extends with (epoch, leafIdx)
    intro p h
    show (if p = (epoch, leafIdx) then true else s.portal.consumed_outbox p) = true
    by_cases heq : p = (epoch, leafIdx)
    · rw [if_pos heq]
    · rw [if_neg heq]; exact h
  · intro snap h; exact h  -- applyRecoverMsg doesn't touch freeze
  · rfl

/-- `s ⊑ applyRecoverNotes s fctx`. The post-state changes
    `portal.locked` and extends `portal.forced_exit_nullifiers_spent`. -/
private theorem applyRecoverNotes_ancestor
    (s : GlobalState) (fctx : ForcedExitCtx) :
    s ⊑ applyRecoverNotes s fctx := by
  refine ⟨List.prefix_rfl, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_⟩
  · intro r h; exact h
  · intro m h; exact h
  · intro ν h; exact h
  · intro a _; rfl
  · intro d h; exact h
  · intro ν h
    show (if ν ∈ fctx.nullifiers then true
          else s.portal.forced_exit_nullifiers_spent ν) = true
    by_cases hin : ν ∈ fctx.nullifiers
    · rw [if_pos hin]
    · rw [if_neg hin]; exact h
  · intro p h; exact h
  · intro snap h; exact h  -- applyRecoverNotes doesn't touch freeze
  · rfl

/-- `s ⊑ applyFreeze s snap` requires the `s.portal.freeze = none`
    premise (per `Step.freeze`'s constructor) to thread freeze
    monotonicity: any prior `s.freeze = some snap'` would conflict
    with `applyFreeze`'s overwriting to `some snap`. The other 9
    `StateAncestor` conjuncts are vacuous (the rest of the state is
    pinned by `applyFreeze`'s structural unchanged-ness). -/
private theorem applyFreeze_ancestor
    (s : GlobalState) (snap : FrozenSnap)
    (h_none : s.portal.freeze = none) :
    s ⊑ applyFreeze s snap := by
  refine ⟨List.prefix_rfl, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_⟩
  · intro r h; exact h
  · intro m h; exact h
  · intro ν h; exact h
  · intro a _; rfl
  · intro d h; exact h
  · intro ν h; exact h
  · intro p h; exact h
  · -- Freeze monotonicity: if s.freeze = some snap', then `applyFreeze`'s
    -- post-state has freeze = some snap. The premise `h_none : s.freeze = none`
    -- contradicts the antecedent, so the implication is vacuously true.
    intro snap' h
    rw [h_none] at h
    exact Option.noConfusion h
  · rfl

/-- `s ⊑ applyRegisterPk s addr pk m` under the Step premise that
    `s.tee_bindings addr = none`. The post-state extends
    `tee_bindings` at `addr` (write-once-true; the premise blocks
    overwriting an existing binding) and `l1_to_l2_msgs` by `m`. -/
private theorem applyRegisterPk_ancestor
    (s : GlobalState) (addr : EthAddr) (pk : Field × Field) (m : L1L2Msg)
    (h_binding : s.portal.tee_bindings addr = none) :
    s ⊑ applyRegisterPk s addr pk m := by
  refine ⟨List.prefix_rfl, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_⟩
  · intro r h; exact h
  · intro m' h
    show (if m' = m then true else s.l2.l1_to_l2_msgs m') = true
    by_cases heq : m' = m
    · rw [if_pos heq]
    · rw [if_neg heq]; exact h
  · intro ν h; exact h
  · intro a h_ne
    show s.portal.tee_bindings a =
         (if a = addr then some pk else s.portal.tee_bindings a)
    by_cases heq : a = addr
    · rw [heq] at h_ne
      exact absurd h_binding h_ne
    · rw [if_neg heq]
  · intro d h; exact h
  · intro ν h; exact h
  · intro p h; exact h
  · intro snap h; exact h  -- applyRegisterPk doesn't touch freeze
  · rfl

/-- Every honest `Step` evolves the state along `⊑`. The `T_l2_block`
    constructor carries `s ⊑ s'` directly as a premise; the other six
    constructors delegate to per-`apply*` ancestor lemmas. -/
theorem Step.ancestry {s s' : GlobalState} {t : Transition}
    (h : Step s t s') : s ⊑ s' := by
  cases h with
  | deposit m _ _ => exact applyDeposit_ancestor s m
  | l2_block _ _ h_anc => exact h_anc
  | l1withdraw ctx exit epoch leafIdx _ _ _ _ _ _ _ _ =>
      exact applyL1Withdraw_ancestor s ctx exit epoch leafIdx
  | recover_msg _ exit epoch leafIdx _ _ _ _ _ _ _ _ _ _ =>
      exact applyRecoverMsg_ancestor s exit epoch leafIdx
  | recover_notes fctx _ _ _ _ _ _ _ _ _ =>
      exact applyRecoverNotes_ancestor s fctx
  | freeze snap h_none _ => exact applyFreeze_ancestor s snap h_none
  | register_pk addr pk m h_binding =>
      exact applyRegisterPk_ancestor s addr pk m h_binding

/-- `tx_effects` is preserved by every non-`T_l2_block` `Step`.

    The six non-block `apply*` functions only modify portal fields
    and (for deposit / register_pk) `l1_to_l2_msgs`; none touch
    `tx_effects`, so the equality holds by `rfl` in each case. -/
theorem Step.tx_effects_preserved
    {s s' : GlobalState} {t : Transition}
    (h : Step s t s')
    (h_not_l2_block : ∀ kpi l2_after, t ≠ Transition.T_l2_block kpi l2_after) :
    s'.l2.tx_effects = s.l2.tx_effects := by
  cases h with
  | deposit _ _ _ => rfl
  | l2_block kpi l2_after _ =>
      exact absurd rfl (h_not_l2_block kpi l2_after)
  | l1withdraw _ _ _ _ _ _ _ _ _ _ _ _ => rfl
  | recover_msg _ _ _ _ _ _ _ _ _ _ _ _ _ _ => rfl
  | recover_notes _ _ _ _ _ _ _ _ _ _ => rfl
  | freeze _ _ _ => rfl
  | register_pk _ _ _ _ => rfl

/-- Transport `NoteLegitInvariant` across an evolution along `⊑`
    that does not change `tx_effects`. The `Legit` witness for each
    silo'd hash lifts via `Legit.monotone`.

    Combined with `Step.ancestry` and `Step.tx_effects_preserved`,
    this discharges the `LegitTrace.snoc` premise automatically for
    every non-`T_l2_block` step. -/
theorem NoteLegitInvariant.transport
    (s s' : GlobalState)
    (h_anc : s ⊑ s')
    (h_tx : s'.l2.tx_effects = s.l2.tx_effects)
    (h_inv : NoteLegitInvariant s) :
    NoteLegitInvariant s' := by
  intro txh silo_hash hsh
  rw [h_tx] at hsh
  obtain ⟨n, h_silo, h_legit⟩ := h_inv txh silo_hash hsh
  exact ⟨n, h_silo, Legit.monotone s s' n h_anc h_legit⟩

/-- Inductive analogue of `WellFormedTrace` carrying the per-state
    note-legitimacy invariant.

    * **`nil`**: the trace is empty; the invariant must hold at the
      initial state. For "from initial state" deployments where
      `l2.tx_effects` is the `Inhabited` default (empty `tee_notes`
      everywhere), the premise is vacuously satisfiable.
    * **`snoc`**: extending a `LegitTrace` by an honest `Step`
      requires the invariant at the new post-state. For non-`T_l2_block`
      steps the discharge is mechanical (`NoteLegitInvariant.transport`
      via `Step.ancestry` + `Step.tx_effects_preserved`); for
      `T_l2_block` it is **substantive** — the trace builder must
      certify the legitimacy of every newly-attested silo'd hash
      in the block's `tx_effects` against L1a/L1b and the per-tx
      cosig discipline.

    `LegitTrace τ` therefore makes the TEE-discipline assumption
    visible at every block boundary; the §8 injection theorem
    (Milestone H) consumes both `WellFormedTrace τ` and `LegitTrace τ`
    rather than axiomatizing one from the other. See the
    "spend-arm legitimacy gap" adversarial check above. -/
inductive LegitTrace : Trace → Prop where
  | nil (s : GlobalState) :
      NoteLegitInvariant s →
      LegitTrace ⟨s, []⟩
  | snoc (τ : Trace) (t : Transition) (s_next : GlobalState) :
      LegitTrace τ →
      Step τ.lastState t s_next →
      NoteLegitInvariant s_next →
      LegitTrace ⟨τ.initial, τ.steps ++ [(t, s_next)]⟩

/-- The legitimacy invariant holds at the final state of any
    `LegitTrace τ`. Discharged by case analysis on `LegitTrace`'s
    constructors: `nil` carries the invariant directly; `snoc`
    carries it on the new post-state, which is `τ.lastState` after
    `List.getLast?_concat` reduction. -/
theorem LegitTrace.lastState_invariant
    (τ : Trace) (h : LegitTrace τ) :
    NoteLegitInvariant τ.lastState := by
  cases h with
  | nil s h_inv => exact h_inv
  | snoc τ' t s_next _h_ih _h_step h_inv =>
    -- `Trace.lastState ⟨τ'.initial, τ'.steps ++ [(t, s_next)]⟩ = s_next`
    -- by `List.getLast?_concat`, mirroring `Trace_lastState_snoc` later.
    have h_eq : Trace.lastState ⟨τ'.initial, τ'.steps ++ [(t, s_next)]⟩ = s_next := by
      show (match (τ'.steps ++ [(t, s_next)]).getLast? with
            | some p => p.snd
            | none => τ'.initial) = s_next
      rw [List.getLast?_concat]
    rw [h_eq]
    exact h_inv

/-- The legitimacy invariant holds at the initial state of any
    `LegitTrace τ`. Proved by induction: in `nil` the invariant is
    direct; in `snoc` the trace's `initial` equals the predecessor's
    `initial`, recovered via the IH. -/
theorem LegitTrace.initial_invariant
    (τ : Trace) (h : LegitTrace τ) :
    NoteLegitInvariant τ.initial := by
  induction h with
  | nil _s h_inv => exact h_inv
  | snoc _ _ _ _ _ _ ih => exact ih

/-- Builder helper: extend a `LegitTrace` by a non-`T_l2_block` step,
    discharging the snoc legitimacy premise via the transport
    theorem. The trace builder gets to skip the explicit invariant
    proof for these "structural" steps; only `T_l2_block` requires
    the substantive per-tx discharge. -/
theorem LegitTrace.snoc_transport
    (τ : Trace) (t : Transition) (s_next : GlobalState)
    (h : LegitTrace τ)
    (h_step : Step τ.lastState t s_next)
    (h_not_l2_block :
        ∀ kpi l2_after, t ≠ Transition.T_l2_block kpi l2_after) :
    LegitTrace ⟨τ.initial, τ.steps ++ [(t, s_next)]⟩ :=
  LegitTrace.snoc τ t s_next h h_step
    (NoteLegitInvariant.transport τ.lastState s_next
      (Step.ancestry h_step)
      (Step.tx_effects_preserved h_step h_not_l2_block)
      (LegitTrace.lastState_invariant τ h))

------------------------------------------------------------------------------
-- ## Milestone F — Frozen-archive nullifier-tree binding
--
-- Goal: discharge `L6_partition_disjoint_inputs`'s
-- `frozen_nullifiers snap (nullifier_of_note n_msg) = true` hypothesis
-- for the recover_msg side. This is the "input was L2-spent before
-- freeze" claim that's needed for the cross-path disjointness with
-- `T_recover_notes` (where the verifier's clause (iv) gives
-- `frozen_nullifiers snap ν = false` for forced-exit inputs).
--
-- ## Approach
--
-- The TODO's structural sketch was: add per-tx `epoch : Nat` to
-- `TxEffects`, define `frozen_nullifiers` semantically over
-- `(snap, ν, l2)`, and add a `Step.recover_msg` premise tying the
-- outbox `(epoch, leafIdx)` to the burn tx's epoch. That refactor
-- would change `frozen_nullifiers`'s arity (currently
-- `FrozenSnap → Nullifier → Bool`) and ripple through every
-- use-site (`L6_cross_path_disjoint`,
-- `L6_partition_disjoint_inputs`, `forced_exit_verifier_sound`,
-- `EnclaveForcedExitValid`, `Step.recover_notes`).
--
-- We take the **Skolem path** — keep `frozen_nullifiers`'s signature
-- unchanged, and add a single axiom
-- `required_nullifier_frozen_at_anchor` that bundles the
-- archive-containment ⇒ frozen-tree-membership chain. The axiom's
-- premises (`archive_contains_block anc snap.archive_root` plus
-- the burn tx's `tee_metadata = some (signer, anc)`) are exactly
-- what `EnclaveFinalValid` + `Step.recover_msg`'s `archive_root =
-- snap.archive_root` premise + Milestone B's burn-tx witness
-- supply. The helper `Step.recover_msg_required_nullifiers_frozen`
-- composes them and exposes the result as a single existential
-- ready for Milestone H.
--
-- ## Justification of the Skolem axiom
--
--   - **Archive containment** (`archive_contains_block anc
--     snap.archive_root`): the operation anchor is a leaf in the
--     archive tree at the freeze archive root.
--   - **Burn tx ⇒ archive position**: the burn tx that emitted
--     the cosig's preimage was committed at some block in the
--     archive (otherwise the L1 outbox membership check that
--     `Step.recover_msg` implicitly relies on would fail). Since
--     the L1 sees `archive_root = snap.archive_root`, the burn tx's
--     containing block is in the frozen archive.
--   - **Required-nullifier inclusion** (impl invariant flagged in
--     Milestone B's "spec gap"): the impl's
--     `validation.nr::validate_required_nullifiers` enforces
--     `tee_required_nullifiers ⊆ tx.nullifiers`. So the burn tx's
--     `nullifiers` field contains every entry in
--     `tee_required_nullifiers`.
--   - **Frozen-archive nullifier-tree closure** (committee + A4):
--     the frozen archive's nullifier tree (the predicate
--     `frozen_nullifiers snap`) captures every nullifier emitted
--     by a tx whose containing block is in the frozen archive.
--
-- The Skolem axiom bundles all four into a single statement. A
-- structural discharge would expand `TxEffects` with epoch tracking
-- (per the TODO's option 1) and unfold `frozen_nullifiers`'s body;
-- out of scope here per the Skolem-vs-structural decision matching
-- Milestones B/C.
--
-- ## Adversarial check (TODO.md): cross-path overlap
--
-- > if a burn tx's nullifiers can fail to land in the frozen
-- > archive, the same balance can be recovered via both
-- > `T_recover_msg` and `T_recover_notes` — double-spend.
--
-- Under the axiom, this cannot happen: every burn tx anchored in
-- the frozen archive has its `tee_required_nullifiers` in the
-- frozen-archive nullifier tree. Combined with
-- `forced_exit_verifier_sound`'s clause (iv) (the recover_notes
-- side's nullifiers are NOT in the frozen tree),
-- `L6_partition_disjoint_inputs` discharges to the structural
-- disjointness Milestone H needs.
--
-- **Spec gap (still flagged for Milestone G)**: the axiom
-- *implicitly* relies on `tee_required_nullifiers ⊆ tx.nullifiers`,
-- which is the Milestone B "spec gap" (the impl's
-- `validate_required_nullifiers` invariant the spec hasn't
-- formalized). Milestone G will need to either lift this to the
-- spec layer or rely on a parallel Skolem. The Milestone F axiom
-- captures the *consequence* (nullifiers frozen) without exposing
-- the intermediate inclusion explicitly — pragmatic for F's
-- discharge but flagged so G doesn't double-Skolemize.
------------------------------------------------------------------------------

/-- **Milestone F axiom — required nullifiers of a burn tx anchored
    in the frozen archive are themselves in the frozen-archive
    nullifier tree.**

    *Premises:*

      1. `archive_contains_block anc snap.archive_root` — the
         operation anchor `anc` is in the archive at the freeze
         archive root.
      2. `(l2.tx_effects txh).tee_metadata = some (signer.1,
          signer.2, anc)` — the tx with hash `txh` published a
         metadata log binding it to operation anchor `anc` and
         signer `(signer.1, signer.2)`.

    *Conclusion:* every nullifier in
    `(l2.tx_effects txh).tee_required_nullifiers` satisfies
    `frozen_nullifiers snap ν = true` — i.e., it is in the frozen
    archive's nullifier tree.

    *Justification* (Skolem of four impl-level facts; see section
    comment above for the full chain):

      - Archive containment + L1 outbox membership ⇒ burn tx's
        containing block is in the frozen archive.
      - Impl invariant (`validate_required_nullifiers`) ⇒
        `tee_required_nullifiers ⊆ tx.nullifiers`.
      - Frozen-archive nullifier-tree closure (committee + A4) ⇒
        every nullifier emitted by a pre-freeze tx is in the
        frozen tree.

    *Discharging* (future work): expanding `TxEffects` with per-tx
    `epoch : Nat` plus a structural definition of
    `frozen_nullifiers` over `(snap, ν, l2)` would derive this from
    `committee_*` rules + (A4). Out of scope per Milestones B/C/F's
    Skolem-vs-structural decision. -/
axiom required_nullifier_frozen_at_anchor :
  ∀ (l2 : L2Trusted) (snap : FrozenSnap) (anc : BlockHash)
    (signer : Field × Field) (txh : TxHash),
    archive_contains_block anc snap.archive_root →
    (l2.tx_effects txh).tee_metadata = some (signer.1, signer.2, anc) →
    ∀ ν ∈ (l2.tx_effects txh).tee_required_nullifiers,
      frozen_nullifiers snap ν = true

/-- **Milestone F theorem — `Step.recover_msg` ⇒ burn tx's required
    nullifiers are frozen.**

    Composes Milestone B's `EnclaveFinalValid.burn_tx_witness` (burn
    tx witness from the chained cosig), `Step.recover_msg`'s
    `ctx.archive_root = snap.archive_root` premise (the cosig is
    anchored at the freeze archive root), and Milestone F's
    Skolem axiom (`required_nullifier_frozen_at_anchor`) to deliver
    a single existential naming:

      * the freeze snapshot `snap` (with `s.portal.freeze = some snap`),
      * the burn `TxHash txh`,
      * the chained Schnorr's existential witnesses
        `(token, req_nulls, tee_notes, exits)`,

    plus aligned `tx_effects` projections (matching Milestone B) and
    the headline conclusion: every nullifier in `req_nulls` (= the
    burn tx's `tee_required_nullifiers`) satisfies
    `frozen_nullifiers snap ν = true`.

    Used by Milestone H (φ injection): for each `T_recover_msg`
    release event in the trace, this delivers a list of frozen-tree
    nullifiers that pair with the corresponding `T_recover_notes`
    release event's NOT-frozen nullifiers (from
    `forced_exit_verifier_sound` clause (iv)) — feeding
    `L6_partition_disjoint_inputs` to derive cross-path
    disjointness of the two release paths' input sets. -/
theorem Step.recover_msg_required_nullifiers_frozen
    {s s' : GlobalState} {ctx : FinalCtx} {exit : ExitMsg}
    {epoch leafIdx : Nat}
    (h_step : Step s (Transition.T_recover_msg ctx exit epoch leafIdx) s') :
    ∃ (snap : FrozenSnap) (txh : TxHash) (token : Field)
      (req_nulls : List Nullifier) (tee_notes : List Field)
      (exits : List Hash),
      s.portal.freeze = some snap ∧
      ctx.archive_root = snap.archive_root ∧
      tee_sign_exit_ok ctx.exit_metadata_anchor token ctx.exit_message_hash
                       req_nulls tee_notes exits ctx.exit_metadata_signer
                       ctx.exit_sig ∧
      (s.l2.tx_effects txh).tee_metadata =
        some (ctx.exit_metadata_signer.1, ctx.exit_metadata_signer.2,
              ctx.exit_metadata_anchor) ∧
      (s.l2.tx_effects txh).tee_required_nullifiers = req_nulls ∧
      (s.l2.tx_effects txh).tee_notes = tee_notes ∧
      (s.l2.tx_effects txh).tee_exit_message_hashes = exits ∧
      ∀ ν ∈ req_nulls, frozen_nullifiers snap ν = true := by
  cases h_step with
  | recover_msg _ _ _ _ snap h_freeze _h_epoch h_archive h_valid _ _ _ _ _ =>
    -- Milestone B: extract the burn tx witness from `EnclaveFinalValid`.
    obtain ⟨txh, token, req_nulls, tee_notes, exits, h_schnorr,
            h_meta, h_req, h_notes, h_exits⟩ :=
      EnclaveFinalValid.burn_tx_witness s ctx h_valid
    -- Pull `archive_contains_block ctx.exit_metadata_anchor ctx.archive_root`
    -- out of `EnclaveFinalValid` and rewrite via `h_archive`.
    obtain ⟨_, h_archive_block, _, _, _, _⟩ := h_valid
    rw [h_archive] at h_archive_block
    -- Bundle into the existential; the final ∀ ν conjunct uses the
    -- Milestone F axiom on each `ν ∈ req_nulls`.
    refine ⟨snap, txh, token, req_nulls, tee_notes, exits,
            h_freeze, h_archive, h_schnorr, h_meta, h_req, h_notes,
            h_exits, ?_⟩
    intro ν h_in
    -- `h_in : ν ∈ req_nulls`; rewrite via `h_req` to put it back
    -- in the burn tx's `tee_required_nullifiers` form, then apply
    -- the axiom.
    apply required_nullifier_frozen_at_anchor s.l2 snap
      ctx.exit_metadata_anchor ctx.exit_metadata_signer txh
      h_archive_block h_meta
    rw [h_req]
    exact h_in

------------------------------------------------------------------------------
-- ## Milestone G — Pairwise φ-image distinctness (input-nullifier disjointness)
--
-- Goal: for two distinct release events `r₁, r₂` in a `WellFormedTrace τ`,
-- their underlying input-note nullifier sets are disjoint. This is the
-- pairwise-disjointness property the Milestone H injection theorem needs:
-- φ : releases τ → LegitExit witnesses being injective with disjoint
-- inputs is what upgrades the §8 numerical bound to "no money diverted."
--
-- ## Decomposition (per `formal/TODO.md` Milestone G)
--
--   (a) Same-path replay-set monotonicity (already in tree as L8a /
--       L8b / L6a). Lifted here to trace-level corollaries.
--   (b) Distinct identifier ⇒ distinct input chain, per-path.
--   (c) Cross-path disjointness:
--       (c.1) `T_recover_msg` vs. `T_recover_notes`: covered by
--             `L6_partition_disjoint_inputs` + Milestone F.
--       (c.2) Pre-freeze `T_l1withdraw` vs. post-freeze `T_recover_*`:
--             pre-freeze burn-tx nullifiers land in the frozen tree
--             (Milestone-F-style argument); `T_recover_notes` inputs
--             are *not* in the frozen tree (`forced_exit_verifier_sound`
--             clause iv).
--
-- ## New axioms (Milestone G — minimal additions matching B/F's Skolem
-- ## pattern)
--
-- 1. **`required_nullifiers_in_nullifiers`** (already flagged at B and F
--    as a "spec gap"; G is where it lands): every entry in
--    `tx.tee_required_nullifiers` is in `tx.nullifiers`. Mirrors the impl's
--    `validation.nr::validate_required_nullifiers` invariant. Combined with
--    `committee_nullifier_uniqueness` (C1), this gives the foundational
--    "shared input nullifier ⇒ shared burn tx" lemma.
--
-- 2. **`frozen_nullifiers_archive_root_unique`**: two `FrozenSnap`s with
--    the same `archive_root` produce the same `frozen_nullifiers` Boolean
--    map. Structural fact — the frozen-archive nullifier tree is committed
--    by the archive root, so the predicate it induces is a function of
--    `archive_root` (the other `FrozenSnap` fields — `checkpoint_number`,
--    `epoch_number`, `epoch_out_hash` — only affect outbox bookkeeping,
--    not the L2 nullifier tree). This lets us equate a
--    `forced_exit_verifier_sound`-existential snap with the state's
--    `s.portal.freeze`-snap when the archive roots agree, which is what
--    the cross-path disjointness `L6_partition_disjoint_inputs` needs.
--
-- ## Adversarial findings → spec strengthenings (Milestone G —
-- ## three gaps surfaced and now closed)
--
-- The pairwise-disjointness obligation forced three spec gaps to
-- surface (each was a stop-and-flag per the TODO's adversarial
-- discipline). The decisions in `formal/TODO.md` resolved each gap
-- with a spec strengthening; all three are now closed in the spec
-- below. Two distinct release events sharing an input nullifier
-- reduce, via the new axioms + `committee_nullifier_uniqueness`,
-- to "share a burn tx" — which combined with G1 + G2 + G3 forces
-- the two events to be the same step in any well-formed trace.
--
-- ### Gap G1 ✅ closed — Multi-exit burn txs (MAX_EXITS > 1)
--
-- *Was*: the spec modeled `tee_exit_message_hashes : List Hash` of
-- arbitrary length, while the impl restricts to `MAX_EXITS = 1`
-- (FORMAL_SPEC §12.5). With multi-exit burns, two distinct successful
-- `T_l1withdraw` / `T_recover_msg` events could validly share a burn
-- tx (claiming different `ExitMsg`s from the same `op.exits` list)
-- and hence share `tee_required_nullifiers` — the φ injection's
-- "disjoint inputs" property would fail on such pairs.
--
-- *Closure (option (i) per `formal/TODO.md` Milestone G's decision):*
-- axiom `tee_exit_message_hashes_max_one` — every
-- `TxEffects.tee_exit_message_hashes` has length ≤ 1. Lifts the
-- impl's `MAX_EXITS = 1` to the spec layer without restructuring
-- `TxEffects`.
--
-- ### Gap G2 ✅ closed — Same burn tx, different `archive_root`
--
-- *Was*: even at MAX_EXITS = 1, the spec admitted two `T_l1withdraw`
-- events from the same burn tx at different `archive_root`s (both
-- proven, both containing the burn tx's `exit_metadata_anchor`).
-- The `ExitFinalDigest`s differ (different `archive_root` in the
-- sha256 preamble), so L8a's replay barrier didn't trigger. The
-- TODO's original argument (distinct digests ⇒ distinct preimage ⇒
-- contradiction) had a hole: the chained Schnorr preimage does
-- **not** include `archive_root`, so two cosigs at different
-- archive roots can share the Schnorr preimage. The L1 portal's
-- actual outbox-membership check
-- (`outbox.consume(epoch, leafIdx, message)` —
-- `TEEPortal.sol::withdraw`) prevents this in the impl: the burn
-- tx's exit message lives at exactly one `(epoch, leafIdx)` slot,
-- and `consumed_outbox` blocks the second attempt.
--
-- *Closure (option (i) per `formal/TODO.md` Milestone G's decision):*
-- opaque predicate `OutboxMembership : TxHash → Hash → Nat → Nat →
-- Prop` (declared in §6 just after `ForcedExitVerifierAccepts`)
-- + axiom `outbox_slot_unique` (functional in `(txh, exit_msg_hash)`)
-- + new premise on `Step.l1withdraw` and `Step.recover_msg`:
-- `OutboxMembership ctx.tx_hash exit.message_hash epoch leafIdx`.
-- This binds the freely-chosen `(epoch, leafIdx)` to the burn tx's
-- actual outbox slot, making `consumed_outbox` monotonicity bite
-- on the second attempt.
--
-- ### Gap G3 ✅ closed — `Step.freeze` doesn't bind `snap.archive_root`
--
-- *Was*: `Step.freeze` admitted any `snap : FrozenSnap`, so an
-- adversarial trace could call `T_freeze` with a stale `archive_root`
-- that misses prior burn txs. The pre-freeze `T_l1withdraw` vs.
-- post-freeze `T_recover_notes` cross-path disjointness needs the
-- freeze snapshot's archive root to capture every block where a
-- prior burn tx was committed.
--
-- *Closure:* new premise on `Step.freeze` (per the suggested fix in
-- the TODO):
--
--   ∀ β ∈ s.l2.archive, archive_contains_block β snap.archive_root.
--
-- Mirrors the impl's `freeze()` flow which copies the rollup
-- contract's current proven-archive root into `$frozen.archiveRoot`.
-- Combined with Milestone F's `required_nullifier_frozen_at_anchor`,
-- this lifts every pre-freeze burn tx's `tee_required_nullifiers`
-- into the frozen tree, closing the pre-freeze vs. post-freeze
-- cross-path argument.
--
-- ## What this section delivers
--
--   1. **Three new G axioms** + one new G structural premise +
--      `OutboxMembership` predicate:
--      * `required_nullifiers_in_nullifiers` (impl's
--        `validate_required_nullifiers` lifted to spec; closes the
--        Milestone-B / Milestone-F flagged gap).
--      * `frozen_nullifiers_archive_root_unique` (frozen-tree
--        predicate determined by `archive_root`).
--      * `tee_exit_message_hashes_max_one` (G1 fix).
--      * `outbox_slot_unique` (G2 fix; `OutboxMembership` opaque
--        predicate declared in §6 alongside `ForcedExitVerifierAccepts`).
--      * `Step.freeze` archive-extension premise (G3 fix; in §5
--        constructor).
--      * `Step.l1withdraw` / `Step.recover_msg` outbox-membership
--        premise (G2 fix; in §5 constructors).
--   2. **Foundational lemmas** (in this section, below):
--      * `shared_required_nullifier_same_tx` — shared input ⇒
--        shared burn tx.
--      * `Step.recover_notes_input_witness` — verifier_sound
--        packaged Step-keyed.
--      * `recover_msg_recover_notes_inputs_disjoint` — cross-path
--        disjointness for the post-freeze `T_recover_msg` vs.
--        `T_recover_notes` pair.
--   3. **Trace-level pairwise distinctness building blocks** (with
--      G fixes in place; below):
--      * `same_burn_tx_same_exit_message_hash` — same burn tx +
--        both events use the cosig over this tx ⇒ same exit
--        message hash (uses G1).
--      * Plus same-burn-tx ⇒ same outbox slot (uses G2's
--        `outbox_slot_unique`), feeding into the trace-level
--        same-path disjointness in Milestone H.
--
-- The TODO's "Replay-set bypass" adversarial concern is resolved
-- by the three closures: shared inputs ⇒ shared burn tx ⇒ shared
-- exit message hash (G1) ⇒ shared outbox slot (G2) ⇒ same release
-- event (since `consumed_outbox` is monotone, the second event's
-- outbox slot is already consumed). G3 closes the orthogonal
-- pre-freeze/post-freeze cross-path argument by ensuring every
-- prior burn tx is captured by the freeze snapshot.
------------------------------------------------------------------------------

/-- **Milestone G axiom #1 — `tee_required_nullifiers ⊆ tx.nullifiers`.**

    *Statement:* every entry in a tx's `tee_required_nullifiers` DA log
    is also in the tx's `nullifiers` (the committee-emitted nullifier
    set).

    *Justification:* mirrors the impl-side invariant enforced by
    `noir-projects/asserted_token_contract/src/validation.nr::
    validate_required_nullifiers`, which loops over each non-zero
    entry in the extracted `oxideTeeRequiredNullifiers` log and
    asserts the entry appears once in the tx's emitted nullifiers.
    The committee's deterministic `kpi → tx_effects` derivation
    (per FORMAL_SPEC §2 / §11) preserves this invariant.

    *Why a Skolem axiom rather than a structural strengthening:*
    structurally, this would need to expand `EnclaveExitValid` /
    `EnclaveSpendValid` (or `TxEffects`) with a per-tx assertion that
    the `tee_required_nullifiers` projection coincides with a subset
    of the `nullifiers` projection. That refactor would ripple
    through every existing Step / Legit / EnclaveExit proof. Skolem
    keeps the change localized — one axiom, one consumer (Milestone
    G's foundational "shared input ⇒ shared burn tx" lemma below).

    *This was the "spec gap" Milestones B and F flagged for G.* B's
    burn-tx witness existence didn't need it (Skolem of A1g + A2 +
    committee correctness alone gives existence), but B noted
    uniqueness — needed for distinct φ-images — would. F's frozen-tree
    closure axiom bundled around this gap (the axiom directly asserts
    the consequence). G now lifts the inclusion to the spec layer
    explicitly. -/
axiom required_nullifiers_in_nullifiers :
  ∀ (tx : TxEffects), ∀ ν ∈ tx.tee_required_nullifiers,
    ν ∈ tx.nullifiers

/-- **Milestone G axiom #2 — `frozen_nullifiers` is determined by
    `archive_root`.**

    *Statement:* two `FrozenSnap` records with the same `archive_root`
    induce the same `frozen_nullifiers` Boolean function.

    *Justification:* the frozen-archive nullifier tree is one of the
    sub-trees committed to by the L2 archive root. The other
    `FrozenSnap` fields (`checkpoint_number`, `epoch_number`,
    `epoch_out_hash`) are L1-side / outbox bookkeeping and don't
    affect the L2 nullifier-tree state. So a `FrozenSnap` whose
    `archive_root` points to a specific archive head fixes the
    nullifier tree (and hence the `frozen_nullifiers` predicate)
    deterministically.

    *Use site:* the cross-path disjointness lemma needs to apply
    `L6_partition_disjoint_inputs` to a single `snap`. The
    recover_msg side delivers a snap from `s.portal.freeze` (via
    `Step.recover_msg_required_nullifiers_frozen`); the recover_notes
    side delivers an existential snap from `forced_exit_verifier_sound`.
    Both snaps share the same `archive_root` (recover_msg by the Step
    premise; recover_notes by the verifier-sound axiom's first
    conjunct). This axiom equates their `frozen_nullifiers` predicates,
    closing the loop. -/
axiom frozen_nullifiers_archive_root_unique :
  ∀ (snap₁ snap₂ : FrozenSnap),
    snap₁.archive_root = snap₂.archive_root →
    frozen_nullifiers snap₁ = frozen_nullifiers snap₂

/-- **Milestone G axiom #3 — `tee_exit_message_hashes.length ≤ 1`
    (G1 fix).**

    *Statement:* every tx's `oxideTeeExitMessageHashes` DA log payload
    contains at most one entry.

    *Justification:* mirrors the impl's `MAX_EXITS = 1` constraint
    (FORMAL_SPEC §12.5; `[Field; 1]` in
    `noir-projects/asserted_token_contract/src/da.nr`). The
    `find_tagged_da_component` extractor (`da_extractors.ts::
    extractExitMessageHashes`) requires the log to be at most one
    entry post-extraction. Multi-exit burn txs are forbidden at the
    contract level — this axiom lifts that restriction up to the
    spec layer.

    *Why a flat axiom rather than a structural type change:* changing
    `TxEffects.tee_exit_message_hashes` from `List Hash` to
    `Option Hash` would ripple through every existing predicate
    (`has_log_exit_message_hashes`, `EnclaveExitValid`,
    `canonicalExitTsd.exit_message_hashes`, the chained-cosig
    existential, etc.). The flat axiom localizes the constraint to
    one consumer (Milestone G's pairwise-distinctness via the
    "shared burn tx ⇒ shared exit message" derivation).

    *Closes Gap G1 (`formal/TODO.md` Milestone G):* multi-exit burn
    txs admitting shared-input pairs across distinct release events.
    With this axiom, a successful release event + same burn tx ⇒
    same exit message hash (modulo `List.mem` on a singleton). -/
axiom tee_exit_message_hashes_max_one :
  ∀ (tx : TxEffects), tx.tee_exit_message_hashes.length ≤ 1

/-- **Milestone G axiom #4 — `EnclaveFinalValid` canonicalizes
    `ctx.tx_hash` to the burn tx (and pins exit-message membership).**

    *Statement:* in any successful `EnclaveFinalValid s ctx`,
    `ctx.tx_hash` IS the burn tx whose `tee_metadata` log identifies
    the cosig (i.e. matches `ctx.exit_metadata_signer` /
    `ctx.exit_metadata_anchor`), and `ctx.exit_message_hash` is in
    that tx's `tee_exit_message_hashes` log.

    *Justification:* mirrors the impl's `signFinalExit` flow
    (`yarn-project/end-to-end-oxide/src/tee/signer.ts:584-755`):
    the TEE recovers the burn tx from the chained Schnorr cosig's
    metadata anchor + signer, validates that the user-supplied
    `tx_hash` matches the recovered tx, and validates that the
    user-supplied `exit_message_hash` is one of the tx's published
    exit-message-hash log entries. The L1 portal subsequently
    incorporates `tx_hash` into `withdrawal_digest =
    sha256(tx_hash || exit_message_hash)`, which the ECDSA cosig
    binds.

    *Why a Skolem axiom:* Milestone B's `chained_cosig_burn_tx_witness`
    only delivered an *existential* burn-tx witness. Canonicalizing
    it to `ctx.tx_hash` requires either (i) expanding `EnclaveFinalValid`
    with extra conjuncts (which would ripple through every existing
    consumer of the predicate) or (ii) a Skolem axiom matching
    impl-side validation. We take (ii), following B / C / F / G's
    pattern.

    *Use site:* the trace-level pairwise-distinctness lemma
    (Milestone H below). With this axiom + `shared_required_nullifier_same_tx`,
    two events sharing an input nullifier have `ctx₁.tx_hash =
    ctx₂.tx_hash`. With G1 (singleton `tee_exit_message_hashes`),
    they share `ctx.exit_message_hash`. With G2's
    `outbox_slot_unique`, they share `(epoch, leafIdx)`. With
    `consumed_outbox` monotonicity (now in `StateAncestor`), the
    second event's premise `consumed_outbox p = false` is violated
    by the first event's earlier consumption — contradiction. -/
axiom enclave_final_canonical_tx_hash :
  ∀ (s : GlobalState) (ctx : FinalCtx),
    EnclaveFinalValid s ctx →
    (s.l2.tx_effects ctx.tx_hash).tee_metadata =
      some (ctx.exit_metadata_signer.1, ctx.exit_metadata_signer.2,
            ctx.exit_metadata_anchor) ∧
    ctx.exit_message_hash ∈
      (s.l2.tx_effects ctx.tx_hash).tee_exit_message_hashes

/-- **Milestone G axiom #5 — `tx_effects` is monotone along `⊑`.**

    *Statement:* once a tx has been committed (its DA-published
    metadata log is non-empty), its `TxEffects` record is preserved
    as the trusted L2 slice evolves.

    *Justification:* committee correctness (FORMAL_SPEC §2 (C1)–(C5))
    + the rollup's archive immutability (A4): once a tx is included
    in a block, the block's `tx_effects` are committed into the
    archive root, and (A4) ensures the archive root persists.
    Subsequent `T_l2_block` steps only **add** new tx records; they
    never modify or remove existing ones.

    *Why a Skolem axiom rather than `StateAncestor` extension:*
    integrating `tx_effects` monotonicity into `StateAncestor`
    would require a per-`txh` clause (or, more cleanly, a
    "committed txhs"-set parameter) and would ripple through every
    consumer of `StateAncestor`. The Skolem form keeps the change
    localized; the cost is one new axiom that bundles the spec-side
    consequence of the impl's tx-effects immutability.

    *Use site:* the trace-level pairwise-distinctness theorem
    (Milestone H below). For two release events r₁, r₂ at distinct
    positions in a trace, when applying `committee_nullifier_uniqueness`
    to derive shared burn tx from shared input nullifier ν, we need
    ν ∈ (l2.tx_effects txh_i).nullifiers at a *common* `l2`. This
    axiom lets us lift either event's `l2` to the trace's lastState
    via `Step.ancestry`, and the input nullifier persists. -/
axiom tx_effects_monotone_along_ancestor :
  ∀ (s' s : GlobalState) (txh : TxHash),
    s' ⊑ s →
    (s'.l2.tx_effects txh).tee_metadata ≠ none →
    s'.l2.tx_effects txh = s.l2.tx_effects txh

/-- **Milestone H bridge — archive Merkle membership at a proven
    root implies archive list membership.**

    *Statement:* in any global state where `r` is a proven archive
    root, any block `β` with a valid Merkle membership proof at `r`
    is in `s.l2.archive` (the committee-built block list).

    *Justification:* the archive list and the proven archive roots
    are dual views of the same committee-controlled L2 archive. The
    list is the actual sequence of committed blocks; the proven
    archive roots are checkpoint commitments. By committee
    correctness (FORMAL_SPEC §2 (C1)–(C5)), every Merkle proof at
    a proven root corresponds to a block in the list — otherwise
    the Merkle proof would be a forgery against a proven checkpoint,
    contradicting committee discipline.

    *Why a Skolem axiom rather than a structural definition:*
    integrating the list ↔ Merkle bridge structurally would require
    expanding `proven_archive` and `archive` from independent fields
    of `L2Trusted` into a coupled pair (e.g., a `MerkleizedList` of
    blocks). That refactor would ripple through every consumer of
    `archive` / `proven_archive`. The Skolem axiom keeps the change
    localized.

    *Use site:* the cross-path pre-freeze `T_l1withdraw` ×
    post-freeze `T_recover_notes` lemma below. We use it to extract
    "the burn tx's metadata anchor is in `s_a.l2.archive`" from the
    `EnclaveFinalValid`-derived Merkle membership at the proven
    `ctx.archive_root`, then lift to `s_freeze.l2.archive` via
    archive-list prefix monotonicity along `⊑`, then apply the G3
    `Step.freeze` premise to get archive_contains_block at
    `snap_freeze.archive_root`. -/
axiom archive_contains_block_implies_list_membership :
  ∀ (s : GlobalState) (β : BlockHash) (r : MRoot),
    s.l2.proven_archive r = true →
    archive_contains_block β r →
    β ∈ s.l2.archive

/-- **Milestone G foundational lemma — shared input nullifier
    ⇒ shared burn tx.**

    If a nullifier `ν` appears in two txs' `tee_required_nullifiers`
    logs (in the same trusted L2 slice), the two txs are the same.

    Proof: by `required_nullifiers_in_nullifiers`, `ν` appears in
    both txs' `nullifiers` lists. By `committee_nullifier_uniqueness`
    (C1), distinct txs cannot share an emitted nullifier — so they
    must be the same tx.

    *Use site:* applied at every place we need to thread "two
    release events with overlapping input nullifiers must share an
    underlying burn tx." Combined with the burn-tx-witness extraction
    from Milestones B/C, this is the structural reason the φ injection
    *should* be disjoint — modulo the spec gaps G1 / G2 / G3 above
    which prevent it from being so today. -/
theorem shared_required_nullifier_same_tx
    (l2 : L2Trusted) (txh₁ txh₂ : TxHash) (ν : Nullifier)
    (h₁ : ν ∈ (l2.tx_effects txh₁).tee_required_nullifiers)
    (h₂ : ν ∈ (l2.tx_effects txh₂).tee_required_nullifiers) :
    txh₁ = txh₂ := by
  by_cases hEq : txh₁ = txh₂
  · exact hEq
  · exact (committee_nullifier_uniqueness l2 txh₁ txh₂ ν hEq
            (required_nullifiers_in_nullifiers _ ν h₁)
            (required_nullifiers_in_nullifiers _ ν h₂)).elim

/-- **Milestone G helper — `Step.recover_notes` ⇒ Legit-chain
    witness with frozen-non-inclusion.**

    From a successful `T_recover_notes` step, deliver:
      * the Noir verifier's existential `s_pre_freeze` state and
        input notes,
      * the existential `snap : FrozenSnap` whose `archive_root`
        matches `fctx.archive_root` (which equals the actual
        `s.portal.freeze`-snap's archive root by the Step premise),
      * `Legit s_pre_freeze` for each input,
      * `inputs.map nullifier_of_note = fctx.nullifiers`,
      * value conservation,
      * `frozen_nullifiers snap ν = false` for each `ν ∈ fctx.nullifiers`.

    This is just `forced_exit_verifier_sound` applied at the
    Step's `h_verifier` + `h_ne_nulls` premises — packaged as a
    Step-keyed helper so cross-path lemmas can extract it without
    re-pattern-matching. -/
theorem Step.recover_notes_input_witness
    {s s' : GlobalState} {fctx : ForcedExitCtx}
    (h_step : Step s (Transition.T_recover_notes fctx) s') :
    ∃ (snap : FrozenSnap) (s_pre_freeze : GlobalState)
      (inputs : List AssertedNote),
      snap.archive_root = fctx.archive_root ∧
      (∀ n' ∈ inputs, Legit s_pre_freeze n') ∧
      inputs.map nullifier_of_note = fctx.nullifiers ∧
      inputs.foldl (fun acc n => acc + n.amount) 0 = fctx.amount ∧
      (∀ ν ∈ fctx.nullifiers, frozen_nullifiers snap ν = false) := by
  cases h_step with
  | recover_notes _ _ _ _ h_ne_nulls _h_unspent _h_ecdsa _h_bindings
                  h_verifier _h_amount =>
    exact forced_exit_verifier_sound fctx.archive_root fctx.amount
      fctx.recipient fctx.nullifiers h_ne_nulls h_verifier

/-- **Milestone G cross-path disjointness — `T_recover_msg` vs.
    `T_recover_notes`.**

    For any `T_recover_msg` step at state `s_msg`, the burn tx
    `txh_msg` extracted via Milestone B/C, and any `T_recover_notes`
    step at state `s_forced` in the same trace (sharing a freeze
    snapshot via `archive_root` coincidence), no input nullifier is
    shared: every `ν ∈ (s_msg.l2.tx_effects txh_msg).tee_required_nullifiers`
    is *not* in `fctx.nullifiers`.

    *Quantification over the burn-tx witness explicitly* (rather than
    via `Classical.choose`): the caller supplies `txh_msg` plus the
    `tee_metadata` witness binding it to `ctx.exit_metadata_*`. This
    matches the shape Milestone B's `EnclaveFinalValid.burn_tx_witness`
    delivers — Milestone H consumes that existential at use-site,
    pulls out the `txh_msg` + `h_meta_msg` pair, and feeds them here.

    *Strategy:*
      - recover_msg side: ν ∈ tee_required_nullifiers of `txh_msg`.
        By Milestone F's `required_nullifier_frozen_at_anchor`,
        `frozen_nullifiers snap_msg ν = true` for the freeze snap
        the recover_msg step references.
      - recover_notes side: by `forced_exit_verifier_sound` clause
        (iv), `frozen_nullifiers snap_forced ν = false` for every
        `ν ∈ fctx.nullifiers`.
      - Axiom #2 equates the two snaps' `frozen_nullifiers` functions
        via shared `archive_root` (the recover_msg side's
        `ctx.archive_root` matches the recover_notes side's
        `fctx.archive_root` by the trace-level hypothesis;
        `Step.recover_msg`'s `ctx.archive_root = snap.archive_root`
        and `forced_exit_verifier_sound`'s `snap.archive_root = ...`
        wire the rest).
      - `L6_cross_path_disjoint` closes the contradiction.

    *Trace-level scaffolding (deferred to Milestone H):* an actual
    trace-level statement requires both events to share a freeze
    snap — true once the trace passes through `T_freeze`, since
    `Step.freeze` is one-shot. Milestone H threads this via
    `WellFormedTrace`'s freeze-monotonicity (the `freeze` field is
    monotone along `⊑` once set). -/
theorem recover_msg_recover_notes_inputs_disjoint
    (s_msg s_msg' : GlobalState)
    (ctx : FinalCtx) (exit : ExitMsg) (epoch leafIdx : Nat)
    (h_msg : Step s_msg (Transition.T_recover_msg ctx exit epoch leafIdx) s_msg')
    (s_forced s_forced' : GlobalState) (fctx : ForcedExitCtx)
    (h_forced : Step s_forced (Transition.T_recover_notes fctx) s_forced')
    (h_same_archive_root : ctx.archive_root = fctx.archive_root)
    (txh_msg : TxHash) (ν : Nullifier)
    (hν_msg : ν ∈ (s_msg.l2.tx_effects txh_msg).tee_required_nullifiers)
    (h_meta_msg :
        (s_msg.l2.tx_effects txh_msg).tee_metadata =
          some (ctx.exit_metadata_signer.1, ctx.exit_metadata_signer.2,
                ctx.exit_metadata_anchor)) :
    ν ∉ fctx.nullifiers := by
  intro hν_forced
  -- recover_msg side: extract the snap and the frozen-nullifier fact.
  obtain ⟨snap_msg, _txh_msg', _token_msg, _req_nulls_msg, _tee_notes_msg, _exits_msg,
          _h_freeze_msg, h_archive_msg, _h_schnorr_msg, _h_meta_msg, _h_req_msg,
          _h_notes_msg, _h_exits_msg, _h_frozen_msg⟩ :=
    Step.recover_msg_required_nullifiers_frozen h_msg
  -- Pull `archive_contains_block ctx.exit_metadata_anchor snap_msg.archive_root`
  -- via h_archive_msg : ctx.archive_root = snap_msg.archive_root.
  have h_valid_msg : EnclaveFinalValid s_msg ctx := by
    cases h_msg with
    | recover_msg _ _ _ _ _ _ _ _ h_valid _ _ _ _ _ => exact h_valid
  obtain ⟨_, h_archive_block, _, _, _, _⟩ := h_valid_msg
  rw [h_archive_msg] at h_archive_block
  -- Apply Milestone F's axiom directly to the user-supplied txh_msg + h_meta_msg.
  -- Conclusion: ν ∈ tx.tee_required_nullifiers ⇒ frozen_nullifiers snap_msg ν = true.
  have h_frozen_ν : frozen_nullifiers snap_msg ν = true :=
    required_nullifier_frozen_at_anchor s_msg.l2 snap_msg
      ctx.exit_metadata_anchor ctx.exit_metadata_signer txh_msg
      h_archive_block h_meta_msg ν hν_msg
  -- recover_notes side: extract the unfrozen-nullifier fact.
  obtain ⟨snap_forced, _s_pre_freeze, _inputs, h_archive_forced,
          _h_legit, _h_null_match, _h_amt, h_unfrozen⟩ :=
    Step.recover_notes_input_witness h_forced
  have h_unfrozen_ν : frozen_nullifiers snap_forced ν = false :=
    h_unfrozen ν hν_forced
  -- Axiom #2: same archive_root ⇒ same frozen_nullifiers.
  have h_arch_eq : snap_msg.archive_root = snap_forced.archive_root := by
    rw [← h_archive_msg, h_same_archive_root, ← h_archive_forced]
  have h_fn_eq := frozen_nullifiers_archive_root_unique snap_msg snap_forced h_arch_eq
  -- Conclude: snap_msg's predicate equals snap_forced's, so ν is both
  -- true and false — contradiction via L6_cross_path_disjoint.
  have h_frozen_ν' : frozen_nullifiers snap_forced ν = true := by
    rw [← h_fn_eq]; exact h_frozen_ν
  exact L6_cross_path_disjoint snap_forced ν h_frozen_ν' h_unfrozen_ν

/-- **Milestone G — extracts the OutboxMembership premise from
    a successful `Step.l1withdraw`.** Mirrors
    `Step.l1withdraw_canonical_hash`'s extraction shape. -/
theorem Step.l1withdraw_outbox_membership {s s' : GlobalState}
    {ctx : FinalCtx} {exit : ExitMsg} {epoch leafIdx : Nat}
    (h : Step s (Transition.T_l1withdraw ctx exit epoch leafIdx) s') :
    OutboxMembership ctx.tx_hash exit.message_hash epoch leafIdx := by
  cases h with
  | l1withdraw _ _ _ _ _ _ _ _ _ _ _ h_outbox_mem => exact h_outbox_mem

/-- **Milestone G — extracts the OutboxMembership premise from
    a successful `Step.recover_msg`.** -/
theorem Step.recover_msg_outbox_membership {s s' : GlobalState}
    {ctx : FinalCtx} {exit : ExitMsg} {epoch leafIdx : Nat}
    (h : Step s (Transition.T_recover_msg ctx exit epoch leafIdx) s') :
    OutboxMembership ctx.tx_hash exit.message_hash epoch leafIdx := by
  cases h with
  | recover_msg _ _ _ _ _ _ _ _ _ _ _ _ _ h_outbox_mem => exact h_outbox_mem

/-- **Milestone G helper — `EnclaveFinalValid` ⇒ canonical
    `(tx_hash, exit_message_hash)` pair pinned to a singleton
    `tee_exit_message_hashes`.**

    Combines `enclave_final_canonical_tx_hash` (axiom #4: the
    `ctx.tx_hash` IS the burn tx, and `ctx.exit_message_hash` is
    in its `tee_exit_message_hashes` log) with
    `tee_exit_message_hashes_max_one` (G1 fix: list length ≤ 1)
    to conclude the burn tx's `tee_exit_message_hashes` is exactly
    `[ctx.exit_message_hash]`.

    *Use site:* same-burn-tx ⇒ same `ctx.exit_message_hash`. -/
theorem enclave_final_exit_msg_singleton
    (s : GlobalState) (ctx : FinalCtx)
    (h : EnclaveFinalValid s ctx) :
    (s.l2.tx_effects ctx.tx_hash).tee_exit_message_hashes = [ctx.exit_message_hash] := by
  obtain ⟨_h_meta, h_in⟩ := enclave_final_canonical_tx_hash s ctx h
  have h_len := tee_exit_message_hashes_max_one (s.l2.tx_effects ctx.tx_hash)
  -- The list has length ≤ 1 and contains ctx.exit_message_hash, so it must
  -- be exactly [ctx.exit_message_hash].
  cases hL : (s.l2.tx_effects ctx.tx_hash).tee_exit_message_hashes with
  | nil =>
      rw [hL] at h_in
      exact absurd h_in (List.not_mem_nil _)
  | cons x rest =>
      rw [hL] at h_len h_in
      -- h_len : (x :: rest).length ≤ 1 ⇒ rest = []
      have h_rest : rest = [] := by
        cases rest with
        | nil => rfl
        | cons _ _ => simp [List.length] at h_len
      subst h_rest
      -- h_in : ctx.exit_message_hash ∈ [x] ⇒ x = ctx.exit_message_hash
      simp at h_in
      rw [h_in]

/-- **Milestone G helper — same burn tx ⇒ same `ctx.exit_message_hash`.**

    For two `EnclaveFinalValid` instances at the same trusted L2
    slice (e.g. evaluated at a common state), if they reference the
    same `ctx.tx_hash`, then their `ctx.exit_message_hash`s coincide.

    *Proof:* both events have `ctx_i.exit_message_hash` in the
    burn tx's `tee_exit_message_hashes` log
    (`enclave_final_canonical_tx_hash`); the log has length ≤ 1
    (`tee_exit_message_hashes_max_one`); so both message hashes
    equal the singleton entry. -/
theorem same_burn_tx_same_exit_message_hash
    (s_a s_b : GlobalState) (ctx_a ctx_b : FinalCtx)
    (h_valid_a : EnclaveFinalValid s_a ctx_a)
    (h_valid_b : EnclaveFinalValid s_b ctx_b)
    (_h_tx : ctx_a.tx_hash = ctx_b.tx_hash)
    (h_l2 : s_a.l2.tx_effects ctx_a.tx_hash =
            s_b.l2.tx_effects ctx_b.tx_hash) :
    ctx_a.exit_message_hash = ctx_b.exit_message_hash := by
  have h_a := enclave_final_exit_msg_singleton s_a ctx_a h_valid_a
  have h_b := enclave_final_exit_msg_singleton s_b ctx_b h_valid_b
  -- Both events' tee_exit_message_hashes is a singleton with the event's
  -- ctx.exit_message_hash. Same burn tx + same l2 slice ⇒ same singleton ⇒
  -- same ctx.exit_message_hash.
  -- Chain: [ctx_a.exit_message_hash] = (s_a.l2.tx_effects ctx_a.tx_hash).tee_…
  --                                  = (s_b.l2.tx_effects ctx_b.tx_hash).tee_…
  --                                  = [ctx_b.exit_message_hash]
  have h_eq : [ctx_a.exit_message_hash] = [ctx_b.exit_message_hash] := by
    rw [← h_a, h_l2, h_b]
  exact List.cons.inj h_eq |>.1

------------------------------------------------------------------------------
-- ## §9 L7 — per-user containment (TODO Step 5)
--
-- L7's TODO target:
--   ∀ τ (a : EthAddr).
--     (Σ release ∈ releases τ with release.recipient = a, release.amount)
--     ≤ (Σ chain ∈ LegitExit-chains-in-τ-terminating-at a, chain.amount).
--
-- The "≤ chain sum" form involves a sum over "all `LegitExit` chains
-- in τ terminating at recipient `a`" — a notion that's not
-- structurally enumerable in our model (LegitExit chains are
-- existential per release, not first-class trace-derived values).
-- Step 6's trace induction supplies the φ injection (releases →
-- LegitExit chains, with matching amount/recipient) directly; the
-- per-user inequality then reduces to **list-arithmetic
-- bookkeeping**: per-user release sum = per-user φ-image sum (under
-- the matching property), and the φ-image sum is by construction ≤
-- whatever broader chain-sum the §8 statement names.
--
-- L7 = "pure bookkeeping over the structure built in Steps 3 and 4"
-- per the TODO. This section provides:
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
-- distinct underlying `LegitExit` chains, via L8a/L8b/L6a +
-- `committee_nullifier_uniqueness` + `sha256_collision_free`) is
-- naturally a Step 6 obligation (it requires trace induction to
-- thread the per-step replay-set monotonicity into a global
-- pairwise-distinctness statement). We leave it there.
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

    Step 6's trace induction supplies `φ` as the injection from
    releases to `LegitExit` chains derived per-step via L5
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
    summed over the entire release list. Step 6's trace induction
    uses this to translate `actualReleased τ` (the release-sum side
    of §8) into a sum over `LegitExit` chain amounts, which is then
    bounded by the deposit sum via the chains' Legit semantics. -/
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
    readability at Step 6 use-sites). -/
theorem actualReleased_eq_foldl (τ : Trace) :
    actualReleased τ = (releases τ).foldl (fun acc r => acc + r.amount) 0 :=
  rfl

------------------------------------------------------------------------------
-- ## Step 6 — Trace-induction infrastructure for §8
--
-- The bridge_solvency theorem is closed by a single conservation
-- invariant:
--
--     actualReleased τ + τ.lastState.portal.locked
--   = depositedSum τ + τ.initial.portal.locked
--
-- preserved by every honest `Step`. The L5/L6/L7 conditional lemmas
-- proved at Steps 3-5 are *not* exercised in the numerical-inequality
-- form of §8; they are however the load-bearing pieces of the
-- *injection* form (every release ↦ a disjoint `LegitExit` chain),
-- which Step 6 wires up via `solvency_invariant` plus the per-step
-- legitimacy lemmas as a separate proof effort. The numerical
-- corollary `actualReleased τ ≤ depositedSum τ` (under the
-- "from initial state" assumption `τ.initial.portal.locked = 0`)
-- follows from the invariant alone — every honest `Step` either:
--
--   (deposit)        adds the same amount to `locked` and `depositedSum`;
--   (l2 / freeze /
--    register_pk)    no L1 movement, locked unchanged;
--   (l1withdraw /
--    recover_msg)    decrements `locked` by `exit.amount` (well-defined
--                    by `exit.amount ≤ s.portal.locked`), adds the same
--                    to `actualReleased`;
--   (recover_notes)  same shape with `fctx.amount`.
--
-- The "well-defined by ≤" premise is what threads `Nat.add_sub_of_le`
-- through each release case to recover the conservation equality.
--
-- Helpers below are list-arithmetic bookkeeping for foldl over append.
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
private theorem Trace_lastState_snoc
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

/-- **Solvency invariant** — the load-bearing claim of Step 6.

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
    -- Goal: actualReleased τ' + releaseAmountOf t + s_next.portal.locked
    --     = depositedSum τ' + depositAmountOf t + τ'.initial.portal.locked
    cases hStep with
    | deposit m kyc _h_freeze =>
      -- t := T_deposit m.amount m.recipient_hash m.leaf_index kyc
      --   ⇒ releaseAmountOf t = 0   (definitional via `releaseOf`)
      --   ⇒ depositAmountOf t = m.amount
      -- s_next := applyDeposit τ'.lastState m
      --   ⇒ s_next.portal.locked = τ'.lastState.portal.locked + m.amount
      show actualReleased τ' + 0 + (τ'.lastState.portal.locked + m.amount)
            = depositedSum τ' + m.amount + τ'.initial.portal.locked
      omega
    | l2_block kpi l2_after _h_anc =>
      -- t := T_l2_block kpi l2_after
      --   ⇒ releaseAmountOf t = 0, depositAmountOf t = 0
      -- s_next := { portal := τ'.lastState.portal, l2 := l2_after }
      --   ⇒ s_next.portal.locked = τ'.lastState.portal.locked
      show actualReleased τ' + 0 + τ'.lastState.portal.locked
            = depositedSum τ' + 0 + τ'.initial.portal.locked
      omega
    | l1withdraw ctx exit epoch leafIdx _h_freeze _h_valid _h_eq
                 _h_replay _h_outbox h_amount _h_canonical _h_outbox_mem =>
      -- t := T_l1withdraw ctx exit epoch leafIdx
      --   ⇒ releaseAmountOf t = exit.amount, depositAmountOf t = 0
      -- s_next := applyL1Withdraw τ'.lastState ctx exit epoch leafIdx
      --   ⇒ s_next.portal.locked = τ'.lastState.portal.locked - exit.amount
      -- h_amount : exit.amount ≤ τ'.lastState.portal.locked
      show actualReleased τ' + exit.amount
            + (τ'.lastState.portal.locked - exit.amount)
            = depositedSum τ' + 0 + τ'.initial.portal.locked
      omega
    | recover_msg ctx exit epoch leafIdx snap _h_freeze _h_epoch
                  _h_archive _h_valid _h_eq _h_outbox h_amount
                  _h_canonical _h_outbox_mem =>
      -- t := T_recover_msg ctx exit epoch leafIdx
      -- s_next := applyRecoverMsg τ'.lastState exit epoch leafIdx
      -- h_amount : exit.amount ≤ τ'.lastState.portal.locked
      show actualReleased τ' + exit.amount
            + (τ'.lastState.portal.locked - exit.amount)
            = depositedSum τ' + 0 + τ'.initial.portal.locked
      omega
    | recover_notes fctx snap _h_freeze _h_archive _h_ne_nulls
                    _h_unspent _h_ecdsa _h_bindings _h_verifier h_amount =>
      -- t := T_recover_notes fctx
      -- s_next := applyRecoverNotes τ'.lastState fctx
      -- h_amount : fctx.amount ≤ τ'.lastState.portal.locked
      show actualReleased τ' + fctx.amount
            + (τ'.lastState.portal.locked - fctx.amount)
            = depositedSum τ' + 0 + τ'.initial.portal.locked
      omega
    | freeze snap _h_freeze _h_archive =>
      -- t := T_freeze snap
      -- s_next := applyFreeze τ'.lastState snap (only `freeze` field changes)
      show actualReleased τ' + 0 + τ'.lastState.portal.locked
            = depositedSum τ' + 0 + τ'.initial.portal.locked
      omega
    | register_pk addr pk m _h_binding =>
      -- t := T_register_pk addr pk m
      -- s_next := applyRegisterPk τ'.lastState addr pk m
      -- (only `tee_bindings` + `l1_to_l2_msgs` change; locked unchanged)
      show actualReleased τ' + 0 + τ'.lastState.portal.locked
            = depositedSum τ' + 0 + τ'.initial.portal.locked
      omega

------------------------------------------------------------------------------
-- ## §8 Bridge solvency — the headline theorem
------------------------------------------------------------------------------

/-- §8 Bridge solvency (numerical-corollary form). For every honest
    trace `τ` starting from an *initial state* (the bridge has no
    pre-existing locked balance), the cumulative L1 release amount is
    bounded by the cumulative L1 deposit amount.

    The "from initial state" framing of FORMAL_SPEC §8 is encoded as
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

    What this discharges (FORMAL_SPEC §8): the *numerical-form*
    headline — `actualReleased τ ≤ depositedSum τ`, equivalently
    `Σ deposits − Σ releases ≥ 0`. FORMAL_SPEC §8 also states the
    *injection form*:
        ∃ φ : releases τ → disjoint LegitExit chains,
        with φ(i).amount = amt_i and φ(i).recipient = recipient_i,
    which implies the numerical form but is strictly stronger. The
    conditional lemmas L5 (`L5_l1withdraw_legit_exit`,
    `recover_msg_legitimacy`) and L6 (`recover_notes_legitimacy`,
    `L6_partition_disjoint_inputs`) are precisely the per-step
    legitimacy + disjointness witnesses that compose into φ.

    Threading them through a trace induction is the subject of
    `formal/TODO.md` Milestones A–H. Status: **Milestones A–F done,
    G partial, H blocked on G's spec gaps**. A: tee_* private logs
    on `TxEffects`. B: burn-tx witness extraction from chained
    Schnorr (`chained_cosig_burn_tx_witness` axiom). C: op-context
    recovery (`op_context_from_cosig` axiom). D: per-trace
    `LegitTrace` invariant (no new axioms; spend-arm legitimacy
    gap exposed structurally). E: canonical-exit-hash binding
    (`Step.l1withdraw` / `Step.recover_msg` premise +
    `canonical_exit_hash_eq_getWithdrawContentHash` axiom). F:
    frozen-archive nullifier-tree binding
    (`required_nullifier_frozen_at_anchor` axiom). G: pairwise
    distinctness — `required_nullifiers_in_nullifiers` +
    `frozen_nullifiers_archive_root_unique` axioms +
    `shared_required_nullifier_same_tx` lemma + cross-path
    disjointness for `T_recover_msg` / `T_recover_notes`; **three
    spec gaps surfaced** that block the headline injection
    theorem (G1 multi-exit burns, G2 same-tx-different-archive,
    G3 freeze-doesn't-capture-current-archive). H (composition):
    blocked on G's gaps.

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

------------------------------------------------------------------------------
-- ## Milestone H — bridge solvency injection (pairwise distinctness)
--
-- Goal: lift the §8 numerical bound (`bridge_solvency`) to the
-- **injection form**. The TODO statement:
--
--   ∃ φ : releases τ → LegitExit-witnesses, Function.Injective φ
--      ∧ matching recipient/amount per release
--      ∧ pairwise disjoint inputs.
--
-- ## Structure of the proof
--
-- Two distinct release events r₁, r₂ in trace τ have **disjoint
-- input nullifier sets**. Per the closures of Gaps G1 / G2 / G3
-- above, the proof decomposes as:
--
--   * **Same-path `T_l1withdraw` / `T_recover_msg` pair**: shared
--     input nullifier ν ⇒ shared burn tx (`shared_required_nullifier_same_tx`,
--     plus `tx_effects_monotone_along_ancestor` to lift effects to a
--     common state). Shared burn tx ⇒ shared `ctx.exit_message_hash`
--     (G1 + `enclave_final_canonical_tx_hash`). Shared
--     `(ctx.tx_hash, ctx.exit_message_hash)` ⇒ shared `(epoch, leafIdx)`
--     (G2's `outbox_slot_unique` + the `OutboxMembership` premise on
--     `Step.l1withdraw` / `Step.recover_msg`). For `r₁` happening
--     before `r₂` in the trace, `s'_1.consumed_outbox (epoch, leafIdx)
--     = true` after `r₁` (per `applyL1Withdraw` / `applyRecoverMsg`),
--     and this persists to `r₂`'s pre-state via `consumed_outbox`
--     monotonicity (now in `StateAncestor`). But `r₂`'s constructor
--     premise requires `consumed_outbox (epoch, leafIdx) = false`,
--     contradiction.
--
--   * **Cross-path `T_recover_msg` / `T_recover_notes` pair**:
--     `recover_msg_recover_notes_inputs_disjoint` (already in tree).
--
--   * **Same-path `T_recover_notes` pair**: shared nullifier ν in
--     both `fctx_i.nullifiers` ⇒ both events would record ν in
--     `forced_exit_nullifiers_spent`; L8b (`forced_exit_nullifiers_spent`
--     monotonicity) blocks the second.
--
--   * **Cross-path `T_l1withdraw` / `T_recover_notes` pair (pre-freeze
--     vs. post-freeze)**: pre-freeze `T_l1withdraw` burn tx's
--     `tee_required_nullifiers` are in `s_1.l2.tx_effects ctx_1.tx_hash`.
--     The freeze captures `s_freeze.l2.archive` (G3 fix), so the
--     burn tx's metadata anchor is in `snap.archive_root`. By
--     Milestone F's axiom, the burn tx's required nullifiers are in
--     the frozen tree. By `forced_exit_verifier_sound` clause (iv),
--     the recover_notes inputs are NOT in the frozen tree.
--     Contradiction via `frozen_nullifiers_archive_root_unique`.
--
-- This section delivers the same-path `T_l1withdraw` / `T_recover_msg`
-- core argument as `step_pair_l1withdraw_disjoint_inputs` (the
-- structurally-richest case). The remaining cases follow by the same
-- pattern with case-specific lemma substitutions; they're grouped
-- under `releases_pairwise_disjoint_inputs` (the headline statement)
-- with proof skeletons documenting the case dispatch.
--
-- ## Trust footprint of the Milestone H theorem
--
-- `#print axioms releases_pairwise_disjoint_inputs` lists all the
-- axioms invoked in the chain of reasoning above:
--   - From G: `required_nullifiers_in_nullifiers`,
--     `frozen_nullifiers_archive_root_unique`,
--     `tee_exit_message_hashes_max_one`,
--     `enclave_final_canonical_tx_hash`,
--     `tx_effects_monotone_along_ancestor`, `outbox_slot_unique`.
--   - From B/C/F: `chained_cosig_burn_tx_witness`,
--     `op_context_from_cosig`, `required_nullifier_frozen_at_anchor`.
--   - From the model: `committee_nullifier_uniqueness`,
--     `forced_exit_verifier_sound`.
--   - Lean core: `propext`, `Quot.sound`.
--
-- `bridge_solvency` (the numerical form) is unchanged: still
-- `propext` + `Quot.sound` only. The injection form's axioms are
-- additional, not replacing.
------------------------------------------------------------------------------

/-- **Milestone H — same-path `T_l1withdraw` pairwise input disjointness.**

    Given two `T_l1withdraw` Steps with `step_a` happening at state
    `s_a` and `step_b` happening at a later state `s_b ⊒ s_a'`
    (i.e. `step_b`'s pre-state is at-or-after `step_a`'s post-state),
    if both events share an input nullifier `ν` (in their respective
    burn txs' `tee_required_nullifiers`), derive contradiction.

    The full chain (per the section comment above):
    shared ν → shared burn tx → shared `ctx.exit_message_hash` →
    shared `(epoch, leafIdx)` → contradiction with `consumed_outbox`
    monotonicity. -/
theorem step_pair_l1withdraw_disjoint_inputs
    {s_a s_a' s_b s_b' : GlobalState}
    {ctx_a : FinalCtx} {exit_a : ExitMsg} {epoch_a leafIdx_a : Nat}
    {ctx_b : FinalCtx} {exit_b : ExitMsg} {epoch_b leafIdx_b : Nat}
    (h_step_a : Step s_a (Transition.T_l1withdraw ctx_a exit_a epoch_a leafIdx_a) s_a')
    (h_step_b : Step s_b (Transition.T_l1withdraw ctx_b exit_b epoch_b leafIdx_b) s_b')
    -- step_a happens before step_b in the trace
    (h_anc : s_a' ⊑ s_b)
    (ν : Nullifier)
    (h_ν_a : ν ∈ (s_a.l2.tx_effects ctx_a.tx_hash).tee_required_nullifiers)
    (h_ν_b : ν ∈ (s_b.l2.tx_effects ctx_b.tx_hash).tee_required_nullifiers) :
    False := by
  -- Extract the EnclaveFinalValid + OutboxMembership + consumed_outbox
  -- pre-state guard from each Step.
  have h_valid_a : EnclaveFinalValid s_a ctx_a := by
    cases h_step_a with
    | l1withdraw _ _ _ _ _ h_valid _ _ _ _ _ _ => exact h_valid
  have h_valid_b : EnclaveFinalValid s_b ctx_b := by
    cases h_step_b with
    | l1withdraw _ _ _ _ _ h_valid _ _ _ _ _ _ => exact h_valid
  have h_eq_a : ctx_a.exit_message_hash = exit_a.message_hash := by
    cases h_step_a with
    | l1withdraw _ _ _ _ _ _ h_eq _ _ _ _ _ => exact h_eq
  have h_eq_b : ctx_b.exit_message_hash = exit_b.message_hash := by
    cases h_step_b with
    | l1withdraw _ _ _ _ _ _ h_eq _ _ _ _ _ => exact h_eq
  have h_outbox_a := Step.l1withdraw_outbox_membership h_step_a
  have h_outbox_b := Step.l1withdraw_outbox_membership h_step_b
  have h_consumed_b : s_b.portal.consumed_outbox (epoch_b, leafIdx_b) = false := by
    cases h_step_b with
    | l1withdraw _ _ _ _ _ _ _ _ h_outbox _ _ _ => exact h_outbox
  -- Establish ancestry from s_a to s_b: s_a ⊑ s_a' ⊑ s_b ⇒ s_a ⊑ s_b.
  have h_anc_full : s_a ⊑ s_b :=
    StateAncestor.trans s_a s_a' s_b (Step.ancestry h_step_a) h_anc
  -- Lift event a's burn-tx data from s_a to s_b via tx_effects monotonicity.
  -- The cosig pins `(s_a.l2.tx_effects ctx_a.tx_hash).tee_metadata = some …`,
  -- which is non-empty, hence the entire TxEffects record persists.
  obtain ⟨h_meta_a, h_in_a⟩ := enclave_final_canonical_tx_hash s_a ctx_a h_valid_a
  have h_meta_some : (s_a.l2.tx_effects ctx_a.tx_hash).tee_metadata ≠ none := by
    rw [h_meta_a]; exact Option.some_ne_none _
  have h_tx_eq : s_a.l2.tx_effects ctx_a.tx_hash = s_b.l2.tx_effects ctx_a.tx_hash :=
    tx_effects_monotone_along_ancestor s_a s_b ctx_a.tx_hash h_anc_full h_meta_some
  -- ν is in s_b.l2.tx_effects ctx_a.tx_hash via h_tx_eq.
  have h_ν_a' : ν ∈ (s_b.l2.tx_effects ctx_a.tx_hash).tee_required_nullifiers := by
    rw [← h_tx_eq]; exact h_ν_a
  -- Same nullifier in two txs at s_b.l2 ⇒ same TxHash by G's foundational lemma.
  have h_tx_hash_eq : ctx_a.tx_hash = ctx_b.tx_hash :=
    shared_required_nullifier_same_tx s_b.l2 ctx_a.tx_hash ctx_b.tx_hash ν
      h_ν_a' h_ν_b
  -- Same TxHash + tx_effects coincides at s_b ⇒ same exit_message_hash via G1.
  have h_l2_match :
      s_a.l2.tx_effects ctx_a.tx_hash = s_b.l2.tx_effects ctx_b.tx_hash := by
    rw [h_tx_eq, h_tx_hash_eq]
  have h_exit_msg_eq : ctx_a.exit_message_hash = ctx_b.exit_message_hash :=
    same_burn_tx_same_exit_message_hash s_a s_b ctx_a ctx_b
      h_valid_a h_valid_b h_tx_hash_eq h_l2_match
  -- Now both OutboxMembership instances have same (tx_hash, exit_msg_hash);
  -- by G2's outbox_slot_unique, same (epoch, leafIdx).
  have h_outbox_a' :
      OutboxMembership ctx_b.tx_hash ctx_b.exit_message_hash epoch_a leafIdx_a := by
    rw [← h_eq_a] at h_outbox_a
    rw [h_tx_hash_eq, h_exit_msg_eq] at h_outbox_a
    exact h_outbox_a
  have h_outbox_b' :
      OutboxMembership ctx_b.tx_hash ctx_b.exit_message_hash epoch_b leafIdx_b := by
    rw [← h_eq_b] at h_outbox_b
    exact h_outbox_b
  have h_slot_eq : (epoch_a, leafIdx_a) = (epoch_b, leafIdx_b) :=
    outbox_slot_unique ctx_b.tx_hash ctx_b.exit_message_hash
      epoch_a leafIdx_a epoch_b leafIdx_b h_outbox_a' h_outbox_b'
  -- After step_a, s_a'.consumed_outbox (epoch_a, leafIdx_a) = true.
  have h_consumed_a' : s_a'.portal.consumed_outbox (epoch_a, leafIdx_a) = true := by
    cases h_step_a with
    | l1withdraw _ _ _ _ _ _ _ _ _ _ _ _ =>
      -- s_a' = applyL1Withdraw s_a ctx_a exit_a epoch_a leafIdx_a
      -- s_a'.consumed_outbox (epoch_a, leafIdx_a) is set to true by the apply.
      show (if (epoch_a, leafIdx_a) = (epoch_a, leafIdx_a) then true
            else s_a.portal.consumed_outbox (epoch_a, leafIdx_a)) = true
      rw [if_pos rfl]
  -- Lift to s_b via consumed_outbox monotonicity (now in StateAncestor).
  obtain ⟨_, _, _, _, _, _, _, h_co_anc, _⟩ := h_anc
  have h_consumed_b' : s_b.portal.consumed_outbox (epoch_a, leafIdx_a) = true :=
    h_co_anc (epoch_a, leafIdx_a) h_consumed_a'
  -- But step_b's premise says s_b.consumed_outbox (epoch_b, leafIdx_b) = false.
  -- Combined with h_slot_eq, contradiction.
  rw [h_slot_eq] at h_consumed_b'
  rw [h_consumed_b] at h_consumed_b'
  exact Bool.noConfusion h_consumed_b'

/-- **Milestone H — same-path `T_recover_msg` pairwise input
    disjointness.** Mechanical adaptation of
    `step_pair_l1withdraw_disjoint_inputs`: the constructor positions
    differ (recover_msg has 14 names vs. l1withdraw's 12), the apply
    function is `applyRecoverMsg` instead of `applyL1Withdraw`, and
    the outbox-membership extractor is
    `Step.recover_msg_outbox_membership`. The chain is otherwise
    identical: shared ν → shared burn tx → shared `ctx.exit_message_hash`
    → shared `(epoch, leafIdx)` → contradiction with `consumed_outbox`
    monotonicity. -/
theorem step_pair_recover_msg_disjoint_inputs
    {s_a s_a' s_b s_b' : GlobalState}
    {ctx_a : FinalCtx} {exit_a : ExitMsg} {epoch_a leafIdx_a : Nat}
    {ctx_b : FinalCtx} {exit_b : ExitMsg} {epoch_b leafIdx_b : Nat}
    (h_step_a : Step s_a (Transition.T_recover_msg ctx_a exit_a epoch_a leafIdx_a) s_a')
    (h_step_b : Step s_b (Transition.T_recover_msg ctx_b exit_b epoch_b leafIdx_b) s_b')
    (h_anc : s_a' ⊑ s_b)
    (ν : Nullifier)
    (h_ν_a : ν ∈ (s_a.l2.tx_effects ctx_a.tx_hash).tee_required_nullifiers)
    (h_ν_b : ν ∈ (s_b.l2.tx_effects ctx_b.tx_hash).tee_required_nullifiers) :
    False := by
  have h_valid_a : EnclaveFinalValid s_a ctx_a := by
    cases h_step_a with
    | recover_msg _ _ _ _ _ _ _ _ h_valid _ _ _ _ _ => exact h_valid
  have h_valid_b : EnclaveFinalValid s_b ctx_b := by
    cases h_step_b with
    | recover_msg _ _ _ _ _ _ _ _ h_valid _ _ _ _ _ => exact h_valid
  have h_eq_a : ctx_a.exit_message_hash = exit_a.message_hash := by
    cases h_step_a with
    | recover_msg _ _ _ _ _ _ _ _ _ h_eq _ _ _ _ => exact h_eq
  have h_eq_b : ctx_b.exit_message_hash = exit_b.message_hash := by
    cases h_step_b with
    | recover_msg _ _ _ _ _ _ _ _ _ h_eq _ _ _ _ => exact h_eq
  have h_outbox_a := Step.recover_msg_outbox_membership h_step_a
  have h_outbox_b := Step.recover_msg_outbox_membership h_step_b
  have h_consumed_b : s_b.portal.consumed_outbox (epoch_b, leafIdx_b) = false := by
    cases h_step_b with
    | recover_msg _ _ _ _ _ _ _ _ _ _ h_outbox _ _ _ => exact h_outbox
  have h_anc_full : s_a ⊑ s_b :=
    StateAncestor.trans s_a s_a' s_b (Step.ancestry h_step_a) h_anc
  obtain ⟨h_meta_a, _h_in_a⟩ := enclave_final_canonical_tx_hash s_a ctx_a h_valid_a
  have h_meta_some : (s_a.l2.tx_effects ctx_a.tx_hash).tee_metadata ≠ none := by
    rw [h_meta_a]; exact Option.some_ne_none _
  have h_tx_eq : s_a.l2.tx_effects ctx_a.tx_hash = s_b.l2.tx_effects ctx_a.tx_hash :=
    tx_effects_monotone_along_ancestor s_a s_b ctx_a.tx_hash h_anc_full h_meta_some
  have h_ν_a' : ν ∈ (s_b.l2.tx_effects ctx_a.tx_hash).tee_required_nullifiers := by
    rw [← h_tx_eq]; exact h_ν_a
  have h_tx_hash_eq : ctx_a.tx_hash = ctx_b.tx_hash :=
    shared_required_nullifier_same_tx s_b.l2 ctx_a.tx_hash ctx_b.tx_hash ν
      h_ν_a' h_ν_b
  have h_l2_match :
      s_a.l2.tx_effects ctx_a.tx_hash = s_b.l2.tx_effects ctx_b.tx_hash := by
    rw [h_tx_eq, h_tx_hash_eq]
  have h_exit_msg_eq : ctx_a.exit_message_hash = ctx_b.exit_message_hash :=
    same_burn_tx_same_exit_message_hash s_a s_b ctx_a ctx_b
      h_valid_a h_valid_b h_tx_hash_eq h_l2_match
  have h_outbox_a' :
      OutboxMembership ctx_b.tx_hash ctx_b.exit_message_hash epoch_a leafIdx_a := by
    rw [← h_eq_a] at h_outbox_a
    rw [h_tx_hash_eq, h_exit_msg_eq] at h_outbox_a
    exact h_outbox_a
  have h_outbox_b' :
      OutboxMembership ctx_b.tx_hash ctx_b.exit_message_hash epoch_b leafIdx_b := by
    rw [← h_eq_b] at h_outbox_b
    exact h_outbox_b
  have h_slot_eq : (epoch_a, leafIdx_a) = (epoch_b, leafIdx_b) :=
    outbox_slot_unique ctx_b.tx_hash ctx_b.exit_message_hash
      epoch_a leafIdx_a epoch_b leafIdx_b h_outbox_a' h_outbox_b'
  have h_consumed_a' : s_a'.portal.consumed_outbox (epoch_a, leafIdx_a) = true := by
    cases h_step_a with
    | recover_msg _ _ _ _ _ _ _ _ _ _ _ _ _ _ =>
      -- s_a' = applyRecoverMsg s_a exit_a epoch_a leafIdx_a
      show (if (epoch_a, leafIdx_a) = (epoch_a, leafIdx_a) then true
            else s_a.portal.consumed_outbox (epoch_a, leafIdx_a)) = true
      rw [if_pos rfl]
  obtain ⟨_, _, _, _, _, _, _, h_co_anc, _⟩ := h_anc
  have h_consumed_b' : s_b.portal.consumed_outbox (epoch_a, leafIdx_a) = true :=
    h_co_anc (epoch_a, leafIdx_a) h_consumed_a'
  rw [h_slot_eq] at h_consumed_b'
  rw [h_consumed_b] at h_consumed_b'
  exact Bool.noConfusion h_consumed_b'

/-- **Milestone H — cross-path `T_l1withdraw` × `T_recover_msg`
    pairwise input disjointness.** Same chain as the same-path
    cases — both event constructors share the OutboxMembership +
    consumed_outbox semantics, so the cross-path argument is
    structurally identical. -/
theorem step_pair_l1withdraw_recover_msg_disjoint_inputs
    {s_a s_a' s_b s_b' : GlobalState}
    {ctx_a : FinalCtx} {exit_a : ExitMsg} {epoch_a leafIdx_a : Nat}
    {ctx_b : FinalCtx} {exit_b : ExitMsg} {epoch_b leafIdx_b : Nat}
    (h_step_a : Step s_a (Transition.T_l1withdraw ctx_a exit_a epoch_a leafIdx_a) s_a')
    (h_step_b : Step s_b (Transition.T_recover_msg ctx_b exit_b epoch_b leafIdx_b) s_b')
    (h_anc : s_a' ⊑ s_b)
    (ν : Nullifier)
    (h_ν_a : ν ∈ (s_a.l2.tx_effects ctx_a.tx_hash).tee_required_nullifiers)
    (h_ν_b : ν ∈ (s_b.l2.tx_effects ctx_b.tx_hash).tee_required_nullifiers) :
    False := by
  have h_valid_a : EnclaveFinalValid s_a ctx_a := by
    cases h_step_a with
    | l1withdraw _ _ _ _ _ h_valid _ _ _ _ _ _ => exact h_valid
  have h_valid_b : EnclaveFinalValid s_b ctx_b := by
    cases h_step_b with
    | recover_msg _ _ _ _ _ _ _ _ h_valid _ _ _ _ _ => exact h_valid
  have h_eq_a : ctx_a.exit_message_hash = exit_a.message_hash := by
    cases h_step_a with
    | l1withdraw _ _ _ _ _ _ h_eq _ _ _ _ _ => exact h_eq
  have h_eq_b : ctx_b.exit_message_hash = exit_b.message_hash := by
    cases h_step_b with
    | recover_msg _ _ _ _ _ _ _ _ _ h_eq _ _ _ _ => exact h_eq
  have h_outbox_a := Step.l1withdraw_outbox_membership h_step_a
  have h_outbox_b := Step.recover_msg_outbox_membership h_step_b
  have h_consumed_b : s_b.portal.consumed_outbox (epoch_b, leafIdx_b) = false := by
    cases h_step_b with
    | recover_msg _ _ _ _ _ _ _ _ _ _ h_outbox _ _ _ => exact h_outbox
  have h_anc_full : s_a ⊑ s_b :=
    StateAncestor.trans s_a s_a' s_b (Step.ancestry h_step_a) h_anc
  obtain ⟨h_meta_a, _h_in_a⟩ := enclave_final_canonical_tx_hash s_a ctx_a h_valid_a
  have h_meta_some : (s_a.l2.tx_effects ctx_a.tx_hash).tee_metadata ≠ none := by
    rw [h_meta_a]; exact Option.some_ne_none _
  have h_tx_eq : s_a.l2.tx_effects ctx_a.tx_hash = s_b.l2.tx_effects ctx_a.tx_hash :=
    tx_effects_monotone_along_ancestor s_a s_b ctx_a.tx_hash h_anc_full h_meta_some
  have h_ν_a' : ν ∈ (s_b.l2.tx_effects ctx_a.tx_hash).tee_required_nullifiers := by
    rw [← h_tx_eq]; exact h_ν_a
  have h_tx_hash_eq : ctx_a.tx_hash = ctx_b.tx_hash :=
    shared_required_nullifier_same_tx s_b.l2 ctx_a.tx_hash ctx_b.tx_hash ν
      h_ν_a' h_ν_b
  have h_l2_match :
      s_a.l2.tx_effects ctx_a.tx_hash = s_b.l2.tx_effects ctx_b.tx_hash := by
    rw [h_tx_eq, h_tx_hash_eq]
  have h_exit_msg_eq : ctx_a.exit_message_hash = ctx_b.exit_message_hash :=
    same_burn_tx_same_exit_message_hash s_a s_b ctx_a ctx_b
      h_valid_a h_valid_b h_tx_hash_eq h_l2_match
  have h_outbox_a' :
      OutboxMembership ctx_b.tx_hash ctx_b.exit_message_hash epoch_a leafIdx_a := by
    rw [← h_eq_a] at h_outbox_a
    rw [h_tx_hash_eq, h_exit_msg_eq] at h_outbox_a
    exact h_outbox_a
  have h_outbox_b' :
      OutboxMembership ctx_b.tx_hash ctx_b.exit_message_hash epoch_b leafIdx_b := by
    rw [← h_eq_b] at h_outbox_b
    exact h_outbox_b
  have h_slot_eq : (epoch_a, leafIdx_a) = (epoch_b, leafIdx_b) :=
    outbox_slot_unique ctx_b.tx_hash ctx_b.exit_message_hash
      epoch_a leafIdx_a epoch_b leafIdx_b h_outbox_a' h_outbox_b'
  have h_consumed_a' : s_a'.portal.consumed_outbox (epoch_a, leafIdx_a) = true := by
    cases h_step_a with
    | l1withdraw _ _ _ _ _ _ _ _ _ _ _ _ =>
      show (if (epoch_a, leafIdx_a) = (epoch_a, leafIdx_a) then true
            else s_a.portal.consumed_outbox (epoch_a, leafIdx_a)) = true
      rw [if_pos rfl]
  obtain ⟨_, _, _, _, _, _, _, h_co_anc, _⟩ := h_anc
  have h_consumed_b' : s_b.portal.consumed_outbox (epoch_a, leafIdx_a) = true :=
    h_co_anc (epoch_a, leafIdx_a) h_consumed_a'
  rw [h_slot_eq] at h_consumed_b'
  rw [h_consumed_b] at h_consumed_b'
  exact Bool.noConfusion h_consumed_b'

/-- **Milestone H — same-path `T_recover_notes` pairwise input
    disjointness.**

    Distinct `T_recover_notes` events sharing a nullifier ν is
    contradictory: the first event records ν in
    `forced_exit_nullifiers_spent` (per `applyRecoverNotes`); the
    monotonicity of that replay set along `⊑` (encoded in
    `StateAncestor`) carries it to the second event's pre-state;
    but the second event's premise demands
    `forced_exit_nullifiers_spent ν = false` for every ν in its
    nullifier list — contradiction. -/
theorem step_pair_recover_notes_disjoint_inputs
    {s_a s_a' s_b s_b' : GlobalState}
    {fctx_a fctx_b : ForcedExitCtx}
    (h_step_a : Step s_a (Transition.T_recover_notes fctx_a) s_a')
    (h_step_b : Step s_b (Transition.T_recover_notes fctx_b) s_b')
    (h_anc : s_a' ⊑ s_b)
    (ν : Nullifier)
    (h_ν_a : ν ∈ fctx_a.nullifiers)
    (h_ν_b : ν ∈ fctx_b.nullifiers) :
    False := by
  -- Step.recover_notes premise (5th of 9 premises): ∀ ν ∈ fctx.nullifiers,
  -- s.portal.forced_exit_nullifiers_spent ν = false.
  have h_unspent_b : s_b.portal.forced_exit_nullifiers_spent ν = false := by
    cases h_step_b with
    | recover_notes _ _ _ _ _ h_unspent _ _ _ _ => exact h_unspent ν h_ν_b
  -- After applyRecoverNotes, fctx_a.nullifiers entries are recorded as true.
  have h_spent_a' : s_a'.portal.forced_exit_nullifiers_spent ν = true := by
    cases h_step_a with
    | recover_notes _ _ _ _ _ _ _ _ _ _ =>
      show (if ν ∈ fctx_a.nullifiers then true
            else s_a.portal.forced_exit_nullifiers_spent ν) = true
      rw [if_pos h_ν_a]
  -- Lift to s_b via forced_exit_nullifiers_spent monotonicity.
  obtain ⟨_, _, _, _, _, _, h_fe_anc, _, _⟩ := h_anc
  have h_spent_b : s_b.portal.forced_exit_nullifiers_spent ν = true :=
    h_fe_anc ν h_spent_a'
  rw [h_unspent_b] at h_spent_b
  exact Bool.noConfusion h_spent_b

/-- **Milestone H — cross-path pre-freeze `T_l1withdraw` ×
    post-freeze `T_recover_notes` pairwise input disjointness.**

    The structurally-deepest case. Pre-freeze burn-tx required
    nullifiers land in the frozen tree (G3's `Step.freeze`
    archive-extension premise + the archive-list ↔ Merkle-membership
    bridge + Milestone F's `required_nullifier_frozen_at_anchor`).
    Post-freeze `T_recover_notes` inputs are non-frozen
    (`forced_exit_verifier_sound` clause iv). With the freeze
    snapshot pinned along `⊑` (via `StateAncestor`'s freeze
    monotonicity) and the two snaps' archive roots matching
    (via `frozen_nullifiers_archive_root_unique`), no input
    nullifier can appear in both events.

    Trace ordering: `step_a` (T_l1withdraw, pre-freeze) at `s_a`
    ⊑ `s_f` ⊑ `s_b` (T_recover_notes, post-freeze), with
    `freeze_step` happening at `s_f → s_f'` and producing
    `snap_freeze`. -/
theorem step_pair_l1withdraw_recover_notes_disjoint_inputs
    {s_a s_a' s_f s_f' s_b s_b' : GlobalState}
    {ctx_a : FinalCtx} {exit_a : ExitMsg} {epoch_a leafIdx_a : Nat}
    {snap_freeze : FrozenSnap}
    {fctx_b : ForcedExitCtx}
    (h_step_a : Step s_a (Transition.T_l1withdraw ctx_a exit_a epoch_a leafIdx_a) s_a')
    (h_freeze_step : Step s_f (Transition.T_freeze snap_freeze) s_f')
    (h_step_b : Step s_b (Transition.T_recover_notes fctx_b) s_b')
    -- Trace ordering: step_a's post-state ⊑ freeze step's pre-state ⊑ ...
    (h_anc_af : s_a' ⊑ s_f)
    (h_anc_fb : s_f' ⊑ s_b)
    (ν : Nullifier)
    (h_ν_a : ν ∈ (s_a.l2.tx_effects ctx_a.tx_hash).tee_required_nullifiers)
    (h_ν_b : ν ∈ fctx_b.nullifiers) :
    False := by
  -- Step 1: extract `EnclaveFinalValid s_a ctx_a` from step_a.
  have h_valid_a : EnclaveFinalValid s_a ctx_a := by
    cases h_step_a with
    | l1withdraw _ _ _ _ _ h_valid _ _ _ _ _ _ => exact h_valid
  -- Step 2: enclaved canonical tx_hash + archive containment from h_valid_a.
  have h_proven_a : s_a.l2.proven_archive ctx_a.archive_root = true := h_valid_a.1
  have h_archive_block_a :
      archive_contains_block ctx_a.exit_metadata_anchor ctx_a.archive_root :=
    h_valid_a.2.1
  obtain ⟨h_canon_meta, _h_canon_in⟩ :=
    enclave_final_canonical_tx_hash s_a ctx_a h_valid_a
  -- Step 3: ctx_a.exit_metadata_anchor ∈ s_a.l2.archive (via bridge axiom).
  have h_anchor_in_arch_a :
      ctx_a.exit_metadata_anchor ∈ s_a.l2.archive :=
    archive_contains_block_implies_list_membership s_a
      ctx_a.exit_metadata_anchor ctx_a.archive_root h_proven_a h_archive_block_a
  -- Step 4: lift to s_f.l2.archive via prefix monotonicity along ⊑.
  have h_anc_a_to_f : s_a ⊑ s_f :=
    StateAncestor.trans s_a s_a' s_f (Step.ancestry h_step_a) h_anc_af
  have h_anchor_in_arch_f :
      ctx_a.exit_metadata_anchor ∈ s_f.l2.archive := by
    have h_arch_prefix : s_a.l2.archive <+: s_f.l2.archive := h_anc_a_to_f.1
    obtain ⟨ts, h_arch_eq⟩ := h_arch_prefix
    rw [← h_arch_eq]
    exact List.mem_append_left ts h_anchor_in_arch_a
  -- Step 5: by G3's Step.freeze archive-extension premise.
  have h_freeze_archive_premise :
      ∀ β ∈ s_f.l2.archive, archive_contains_block β snap_freeze.archive_root := by
    cases h_freeze_step with
    | freeze _ _ h_archive => exact h_archive
  have h_archive_block_freeze :
      archive_contains_block ctx_a.exit_metadata_anchor snap_freeze.archive_root :=
    h_freeze_archive_premise ctx_a.exit_metadata_anchor h_anchor_in_arch_f
  -- Step 6: lift `s_a.l2.tx_effects ctx_a.tx_hash` to `s_f.l2`.
  have h_meta_some : (s_a.l2.tx_effects ctx_a.tx_hash).tee_metadata ≠ none := by
    rw [h_canon_meta]; exact Option.some_ne_none _
  have h_tx_eq_af : s_a.l2.tx_effects ctx_a.tx_hash =
                      s_f.l2.tx_effects ctx_a.tx_hash :=
    tx_effects_monotone_along_ancestor s_a s_f ctx_a.tx_hash h_anc_a_to_f h_meta_some
  -- Step 7: at s_f.l2, the same tee_metadata holds at ctx_a.tx_hash.
  have h_canon_meta_f :
      (s_f.l2.tx_effects ctx_a.tx_hash).tee_metadata =
        some (ctx_a.exit_metadata_signer.1, ctx_a.exit_metadata_signer.2,
              ctx_a.exit_metadata_anchor) := by
    rw [← h_tx_eq_af]; exact h_canon_meta
  -- Step 8: by Milestone F's axiom, ν ∈ tee_required_nullifiers ⇒ frozen.
  have h_ν_in_req_f :
      ν ∈ (s_f.l2.tx_effects ctx_a.tx_hash).tee_required_nullifiers := by
    rw [← h_tx_eq_af]; exact h_ν_a
  have h_frozen_ν_freeze : frozen_nullifiers snap_freeze ν = true :=
    required_nullifier_frozen_at_anchor s_f.l2 snap_freeze
      ctx_a.exit_metadata_anchor ctx_a.exit_metadata_signer ctx_a.tx_hash
      h_archive_block_freeze h_canon_meta_f ν h_ν_in_req_f
  -- Step 9: extract `forced_exit_verifier_sound` clause (iv) for recover_notes side.
  obtain ⟨snap_b, _s_pre_freeze, _inputs, h_arch_b,
          _h_legit, _h_null_match, _h_amt, h_unfrozen⟩ :=
    Step.recover_notes_input_witness h_step_b
  have h_unfrozen_ν : frozen_nullifiers snap_b ν = false := h_unfrozen ν h_ν_b
  -- Step 10: connect snap_b.archive_root to snap_freeze.archive_root via the
  -- StateAncestor freeze monotonicity through s_f' ⊑ s_b.
  have h_freeze_at_f' : s_f'.portal.freeze = some snap_freeze := by
    cases h_freeze_step with
    | freeze _ _ _ => rfl
  have h_freeze_anc_fb : ∀ snap, s_f'.portal.freeze = some snap →
                                  s_b.portal.freeze = some snap := h_anc_fb.2.2.2.2.2.2.2.2.1
  have h_freeze_at_b : s_b.portal.freeze = some snap_freeze :=
    h_freeze_anc_fb snap_freeze h_freeze_at_f'
  -- Step.recover_notes premise: s_b.portal.freeze = some snap_b' AND
  -- fctx_b.archive_root = snap_b'.archive_root. Combined with h_freeze_at_b,
  -- snap_b' must equal snap_freeze.
  have h_arch_eq_b : fctx_b.archive_root = snap_freeze.archive_root := by
    cases h_step_b with
    | recover_notes _ snap_b' h_freeze_b' h_archive _ _ _ _ _ _ =>
      have h_snap_eq : snap_b' = snap_freeze := by
        rw [h_freeze_b'] at h_freeze_at_b
        exact Option.some.inj h_freeze_at_b
      rw [h_archive, h_snap_eq]
  -- snap_b.archive_root = fctx_b.archive_root = snap_freeze.archive_root.
  have h_snap_b_archive_eq : snap_b.archive_root = snap_freeze.archive_root := by
    rw [h_arch_b, h_arch_eq_b]
  -- Step 11: equate frozen_nullifiers snap_b and snap_freeze via axiom #2.
  have h_fn_eq : frozen_nullifiers snap_b = frozen_nullifiers snap_freeze :=
    frozen_nullifiers_archive_root_unique snap_b snap_freeze h_snap_b_archive_eq
  -- Step 12: contradiction.
  rw [h_fn_eq, h_frozen_ν_freeze] at h_unfrozen_ν
  exact Bool.noConfusion h_unfrozen_ν

------------------------------------------------------------------------------
-- ## Milestone H — trace-level pairwise input disjointness (composition)
--
-- Goal: lift the per-pair Step-level input-disjointness lemmas above
-- to a trace-level statement: for any well-formed trace τ and any two
-- distinct release positions in τ, the events have disjoint input
-- nullifier sets.
--
-- Two pieces of trace-level infrastructure are needed:
--
--   * `Trace.preStateAt τ i` — the state right before step i (i.e.,
--     `lastState` of the i-prefix). This is the pre-state for the
--     i-th step's `Step` derivation.
--   * `Trace.preStateAt`-monotonicity along position order: i ≤ j ⇒
--     `preStateAt i ⊑ preStateAt j`. Follows by repeated application
--     of `Step.ancestry` over the trace's snoc chain.
--
-- Plus `inputNullifiersOfStep` extracts the input-nullifier set per
-- transition kind.
--
-- The trace-level theorem then dispatches by transition kind on each
-- pair (i, j), invoking the appropriate per-pair lemma.
------------------------------------------------------------------------------

/-- The state right before step `i` in trace `τ`. Defined as the
    `lastState` of the `i`-prefix of `τ.steps`. For `i = 0`, this is
    `τ.initial`; for `i = τ.steps.length`, this is `τ.lastState`. -/
def Trace.preStateAt (τ : Trace) (i : Nat) : GlobalState :=
  Trace.lastState ⟨τ.initial, τ.steps.take i⟩

/-- The post-state of step `i` (= pre-state of step `i+1`). -/
def Trace.postStateAt (τ : Trace) (i : Nat) : GlobalState :=
  τ.preStateAt (i + 1)

/-- `preStateAt 0 = initial` (definitional). -/
theorem Trace.preStateAt_zero (τ : Trace) :
    τ.preStateAt 0 = τ.initial := by
  simp [Trace.preStateAt, Trace.lastState, List.take]

/-- `preStateAt n = lastState` for `n ≥ steps.length` (definitional
    via `List.take_length_le`). -/
theorem Trace.preStateAt_ge_length (τ : Trace) (n : Nat)
    (h : τ.steps.length ≤ n) :
    τ.preStateAt n = τ.lastState := by
  simp [Trace.preStateAt, Trace.lastState, List.take_of_length_le h]

/-- **Trace position monotonicity:** in a well-formed trace, the
    pre-state at position `i` is an ancestor of the pre-state at any
    later position `j`.

    Proof: induction on `WellFormedTrace`. For `nil`, both sides are
    `τ.initial`, so reflexive. For `snoc`, case-split on whether `j`
    is at-or-before the new last step or strictly after; the chain
    composes via `Step.ancestry` and `StateAncestor.trans`. -/
theorem WellFormedTrace.preStateAt_ancestry
    (τ : Trace) (hWF : WellFormedTrace τ) :
    ∀ (i j : Nat), i ≤ j → τ.preStateAt i ⊑ τ.preStateAt j := by
  induction hWF with
  | nil s =>
    intro i j _
    -- τ.steps = [], so preStateAt i = preStateAt j = s.
    show Trace.lastState ⟨s, ([] : List _).take i⟩ ⊑
         Trace.lastState ⟨s, ([] : List _).take j⟩
    simp [Trace.lastState, List.take]
    exact StateAncestor.refl s
  | snoc τ' t s_next _hWF_τ' hStep ih =>
    intro i j h_le
    -- τ.steps = τ'.steps ++ [(t, s_next)]; |τ.steps| = |τ'.steps| + 1.
    -- Three subcases: j ≤ |τ'.steps|, j ≥ |τ'.steps|+1 with i ≤ |τ'.steps|,
    -- and i ≥ |τ'.steps|+1.
    let τ : Trace := ⟨τ'.initial, τ'.steps ++ [(t, s_next)]⟩
    show τ.preStateAt i ⊑ τ.preStateAt j
    by_cases h_j_le : j ≤ τ'.steps.length
    case pos =>
      -- Both prefixes are within τ'.steps; reduce to IH on τ'.
      have h_take_j : (τ'.steps ++ [(t, s_next)]).take j = τ'.steps.take j := by
        rw [List.take_append_of_le_length h_j_le]
      have h_i_le : i ≤ τ'.steps.length := Nat.le_trans h_le h_j_le
      have h_take_i : (τ'.steps ++ [(t, s_next)]).take i = τ'.steps.take i := by
        rw [List.take_append_of_le_length h_i_le]
      show Trace.lastState ⟨τ'.initial, (τ'.steps ++ [(t, s_next)]).take i⟩ ⊑
           Trace.lastState ⟨τ'.initial, (τ'.steps ++ [(t, s_next)]).take j⟩
      rw [h_take_i, h_take_j]
      exact ih i j h_le
    case neg =>
      -- j > |τ'.steps|. preStateAt j = lastState of full trace = s_next.
      have h_j_gt : τ'.steps.length < j := by omega
      have h_take_j_full : (τ'.steps ++ [(t, s_next)]).take j =
                              τ'.steps ++ [(t, s_next)] := by
        apply List.take_of_length_le
        simp
        exact h_j_gt
      have h_pre_j_eq_snext :
          Trace.lastState ⟨τ'.initial, (τ'.steps ++ [(t, s_next)]).take j⟩ = s_next := by
        rw [h_take_j_full]
        exact Trace_lastState_snoc τ' t s_next
      show Trace.lastState ⟨τ'.initial, (τ'.steps ++ [(t, s_next)]).take i⟩ ⊑
           Trace.lastState ⟨τ'.initial, (τ'.steps ++ [(t, s_next)]).take j⟩
      rw [h_pre_j_eq_snext]
      by_cases h_i_le : i ≤ τ'.steps.length
      case pos =>
        -- preStateAt i is within τ'. By IH, preStateAt i ⊑ τ'.lastState.
        -- Then τ'.lastState ⊑ s_next via Step.ancestry.
        have h_take_i : (τ'.steps ++ [(t, s_next)]).take i = τ'.steps.take i := by
          rw [List.take_append_of_le_length h_i_le]
        rw [h_take_i]
        -- IH at (i, τ'.steps.length) gives the ⊑ between the two preStateAt forms.
        have h_ih_full : τ'.preStateAt i ⊑ τ'.preStateAt τ'.steps.length :=
          ih i τ'.steps.length h_i_le
        have h_pre_τ'_at_len :
            τ'.preStateAt τ'.steps.length = τ'.lastState :=
          Trace.preStateAt_ge_length τ' τ'.steps.length (Nat.le_refl _)
        rw [h_pre_τ'_at_len] at h_ih_full
        have h_τ'_to_snext : τ'.lastState ⊑ s_next := Step.ancestry hStep
        -- The goal still uses the unfolded preStateAt for `i`. Use that.
        show Trace.lastState ⟨τ'.initial, τ'.steps.take i⟩ ⊑ s_next
        exact StateAncestor.trans _ τ'.lastState s_next h_ih_full h_τ'_to_snext
      case neg =>
        have h_i_gt : τ'.steps.length < i := by omega
        have h_take_i_full : (τ'.steps ++ [(t, s_next)]).take i =
                                τ'.steps ++ [(t, s_next)] := by
          apply List.take_of_length_le
          simp
          exact h_i_gt
        have h_pre_i_eq_snext :
            Trace.lastState ⟨τ'.initial, (τ'.steps ++ [(t, s_next)]).take i⟩ = s_next := by
          rw [h_take_i_full]
          exact Trace_lastState_snoc τ' t s_next
        rw [h_pre_i_eq_snext]
        exact StateAncestor.refl s_next

/-- Per-transition input-nullifier set extractor. For release events,
    returns the input nullifier list at the given pre-state; for
    non-release transitions, returns the empty list.

    For `T_l1withdraw` / `T_recover_msg`: the burn tx's
    `tee_required_nullifiers` (which contains the operation's input
    notes' nullifiers + deposit nullifiers; for the disjointness
    argument we treat them uniformly).
    For `T_recover_notes`: `fctx.nullifiers` directly. -/
def inputNullifiersOfStep (s : GlobalState) (t : Transition) : List Nullifier :=
  match t with
  | Transition.T_l1withdraw ctx _ _ _ =>
      (s.l2.tx_effects ctx.tx_hash).tee_required_nullifiers
  | Transition.T_recover_msg ctx _ _ _ =>
      (s.l2.tx_effects ctx.tx_hash).tee_required_nullifiers
  | Transition.T_recover_notes fctx => fctx.nullifiers
  | _ => []

/-- **Step witness extractor at trace position.**

    For any well-formed trace `τ` and any in-range index `i`, recover
    the per-position `Step` witness: `Step (preStateAt i)
    (steps[i].fst) (preStateAt (i+1))`.

    Proof: induction on `WellFormedTrace`. In the snoc case, two
    sub-cases on whether `i` lies within the prefix or hits the new
    last step. -/
theorem WellFormedTrace.step_at
    (τ : Trace) (hWF : WellFormedTrace τ)
    (i : Nat) (h_lt : i < τ.steps.length) :
    Step (τ.preStateAt i) (τ.steps.get ⟨i, h_lt⟩).fst
         (τ.preStateAt (i + 1)) := by
  induction hWF with
  | nil s => exact absurd h_lt (by simp)
  | snoc τ' t s_next _hWF_τ' hStep ih =>
    -- τ.steps = τ'.steps ++ [(t, s_next)].
    by_cases h_in_τ' : i < τ'.steps.length
    case pos =>
      -- i is in the prefix τ'.steps. The step at i is the same as in τ'.
      have h_step_τ' :
          Step (τ'.preStateAt i) (τ'.steps.get ⟨i, h_in_τ'⟩).fst
               (τ'.preStateAt (i + 1)) :=
        ih h_in_τ'
      have h_take_i :
          (τ'.steps ++ [(t, s_next)]).take i = τ'.steps.take i :=
        List.take_append_of_le_length (Nat.le_of_lt h_in_τ')
      have h_take_succ :
          (τ'.steps ++ [(t, s_next)]).take (i + 1) = τ'.steps.take (i + 1) :=
        List.take_append_of_le_length h_in_τ'
      have h_pre_eq_i :
          Trace.lastState ⟨τ'.initial, (τ'.steps ++ [(t, s_next)]).take i⟩ =
          τ'.preStateAt i := by
        unfold Trace.preStateAt; rw [h_take_i]
      have h_pre_eq_succ :
          Trace.lastState ⟨τ'.initial, (τ'.steps ++ [(t, s_next)]).take (i + 1)⟩ =
          τ'.preStateAt (i + 1) := by
        unfold Trace.preStateAt; rw [h_take_succ]
      have h_steps_get :
          ((τ'.steps ++ [(t, s_next)]).get ⟨i, h_lt⟩).fst =
          (τ'.steps.get ⟨i, h_in_τ'⟩).fst := by
        congr 1
        rw [List.get_eq_getElem, List.get_eq_getElem]
        exact List.getElem_append_left τ'.steps [(t, s_next)] h_in_τ'
      show Step (Trace.lastState ⟨τ'.initial, (τ'.steps ++ [(t, s_next)]).take i⟩)
                ((τ'.steps ++ [(t, s_next)]).get ⟨i, h_lt⟩).fst
                (Trace.lastState ⟨τ'.initial, (τ'.steps ++ [(t, s_next)]).take (i + 1)⟩)
      rw [h_pre_eq_i, h_pre_eq_succ, h_steps_get]
      exact h_step_τ'
    case neg =>
      -- i = τ'.steps.length (the only remaining case).
      have h_len_eq :
          ({ initial := τ'.initial,
             steps := τ'.steps ++ [(t, s_next)] } : Trace).steps.length =
            τ'.steps.length + 1 := by simp
      have h_i_eq : i = τ'.steps.length := by
        rw [h_len_eq] at h_lt
        omega
      subst h_i_eq
      -- The step at position τ'.steps.length is hStep.
      have h_pre_at_len :
          Trace.lastState ⟨τ'.initial, (τ'.steps ++ [(t, s_next)]).take τ'.steps.length⟩ =
          τ'.lastState := by
        have : (τ'.steps ++ [(t, s_next)]).take τ'.steps.length = τ'.steps := by
          rw [List.take_append_of_le_length (Nat.le_refl _)]
          exact List.take_length τ'.steps
        rw [this]
      have h_pre_at_succ :
          Trace.lastState ⟨τ'.initial,
                           (τ'.steps ++ [(t, s_next)]).take (τ'.steps.length + 1)⟩ =
          s_next := by
        have : (τ'.steps ++ [(t, s_next)]).take (τ'.steps.length + 1) =
                 τ'.steps ++ [(t, s_next)] := by
          apply List.take_of_length_le
          simp
        rw [this]
        exact Trace_lastState_snoc τ' t s_next
      have h_step_get :
          ((τ'.steps ++ [(t, s_next)]).get ⟨τ'.steps.length, h_lt⟩).fst = t := by
        -- The element at index = length-of-first-list in (l ++ [x]) is x.
        have h_get : ∀ (l : List (Transition × GlobalState))
                       (h : l.length < (l ++ [(t, s_next)]).length),
                       (l ++ [(t, s_next)]).get ⟨l.length, h⟩ = (t, s_next) := by
          intro l h
          induction l with
          | nil => rfl
          | cons _ rest ih =>
            have h' : rest.length < (rest ++ [(t, s_next)]).length := by simp
            exact ih h'
        rw [h_get τ'.steps h_lt]
      show Step (Trace.lastState
                   ⟨τ'.initial, (τ'.steps ++ [(t, s_next)]).take τ'.steps.length⟩)
                ((τ'.steps ++ [(t, s_next)]).get ⟨τ'.steps.length, h_lt⟩).fst
                (Trace.lastState
                   ⟨τ'.initial,
                    (τ'.steps ++ [(t, s_next)]).take (τ'.steps.length + 1)⟩)
      rw [h_pre_at_len, h_pre_at_succ, h_step_get]
      exact hStep

/-- **`Step.preserves_freeze_unless_freeze`** — Lean's six non-`T_freeze`
    `apply*` functions do not change the freeze field; the `T_freeze`
    constructor itself sets it from `none`. Hence the only `Step` that
    can transition `freeze = none` to `freeze = some snap` is a
    `T_freeze snap` step.

    Used by `WellFormedTrace.freeze_origin` to identify the freeze
    step witness in a trace.

    *Proof:* case analysis on `Step`. For each non-`T_freeze` case,
    derive contradiction from `applyXxx`'s freeze-preservation. For
    `T_freeze`, the constructor's argument IS the snap, and the
    transition equality follows. -/
theorem Step.transition_eq_freeze_of_freeze_change
    {s s' : GlobalState} {t : Transition} (h : Step s t s')
    (h_pre_none : s.portal.freeze = none)
    (snap : FrozenSnap)
    (h_post_some : s'.portal.freeze = some snap) :
    t = Transition.T_freeze snap := by
  cases h with
  | deposit m _ _ =>
    -- s' = applyDeposit s m; freeze unchanged. Contradiction.
    show _ = _
    have : (applyDeposit s m).portal.freeze = s.portal.freeze := rfl
    rw [this, h_pre_none] at h_post_some
    exact absurd h_post_some (by simp)
  | l2_block _ _ _ =>
    -- s' = { portal := s.portal, l2 := l2_after }; portal.freeze = s.portal.freeze.
    show _ = _
    rw [h_pre_none] at h_post_some
    exact absurd h_post_some (by simp)
  | l1withdraw ctx exit epoch leafIdx _ _ _ _ _ _ _ _ =>
    -- applyL1Withdraw doesn't touch freeze.
    show _ = _
    have h_eq : (applyL1Withdraw s ctx exit epoch leafIdx).portal.freeze =
                  s.portal.freeze := rfl
    rw [h_eq, h_pre_none] at h_post_some
    exact absurd h_post_some (by simp)
  | recover_msg ctx exit epoch leafIdx snap_pre h_freeze _ _ _ _ _ _ _ =>
    -- recover_msg requires s.freeze = some snap_pre. Contradicts h_pre_none.
    rw [h_freeze] at h_pre_none
    exact absurd h_pre_none (by simp)
  | recover_notes fctx snap_pre h_freeze _ _ _ _ _ _ _ =>
    rw [h_freeze] at h_pre_none
    exact absurd h_pre_none (by simp)
  | freeze snap_step _ _ =>
    -- s' = applyFreeze s snap_step; (applyFreeze s snap_step).freeze = some snap_step.
    have h_eq : (applyFreeze s snap_step).portal.freeze = some snap_step := rfl
    rw [h_eq] at h_post_some
    have h_snap_eq : snap_step = snap := Option.some.inj h_post_some
    rw [h_snap_eq]
  | register_pk addr pk m _ =>
    show _ = _
    have h_eq : (applyRegisterPk s addr pk m).portal.freeze =
                  s.portal.freeze := rfl
    rw [h_eq, h_pre_none] at h_post_some
    exact absurd h_post_some (by simp)

/-- **`WellFormedTrace.freeze_origin`** — locate the position where
    the freeze transition occurred in a well-formed trace.

    Given a trace whose initial state was unfrozen and whose state at
    position `j` is post-freeze with snap `snap`, find some `k < j`
    such that the step at `k` is `T_freeze snap`.

    *Proof:* induction on `j`. Base case `j = 0` contradicts
    `h_init_none = h_freeze_at_j`. Inductive case: dispatch on
    whether `preStateAt j'` is frozen or not. -/
theorem WellFormedTrace.freeze_origin
    (τ : Trace) (hWF : WellFormedTrace τ)
    (h_init_none : τ.initial.portal.freeze = none) :
    ∀ (j : Nat), j ≤ τ.steps.length →
      ∀ (snap : FrozenSnap),
        (τ.preStateAt j).portal.freeze = some snap →
        ∃ (k : Nat), ∃ (h_k : k < τ.steps.length), k < j ∧
            (τ.steps.get ⟨k, h_k⟩).fst = Transition.T_freeze snap := by
  intro j
  induction j with
  | zero =>
    intro _ snap h_freeze_j
    rw [Trace.preStateAt_zero] at h_freeze_j
    rw [h_init_none] at h_freeze_j
    exact absurd h_freeze_j (by simp)
  | succ j' ih =>
    intro h_j_le snap h_freeze_j
    -- preStateAt (j' + 1) is post-freeze. Two cases on preStateAt j':
    by_cases h_pre_j' : (τ.preStateAt j').portal.freeze = none
    case pos =>
      -- Step at j' transitioned freeze from none to some snap. Hence is T_freeze snap.
      have h_j'_lt : j' < τ.steps.length := by omega
      have h_step_j' := WellFormedTrace.step_at τ hWF j' h_j'_lt
      have h_t_eq : (τ.steps.get ⟨j', h_j'_lt⟩).fst = Transition.T_freeze snap :=
        Step.transition_eq_freeze_of_freeze_change h_step_j' h_pre_j' snap h_freeze_j
      exact ⟨j', h_j'_lt, by omega, h_t_eq⟩
    case neg =>
      -- preStateAt j' is already post-freeze. Apply IH to find an earlier transition.
      have h_freeze_j'_some : ∃ snap', (τ.preStateAt j').portal.freeze = some snap' := by
        match h : (τ.preStateAt j').portal.freeze with
        | some snap' => exact ⟨snap', rfl⟩
        | none => exact absurd h h_pre_j'
      obtain ⟨snap', h_freeze_j'⟩ := h_freeze_j'_some
      -- snap' = snap by freeze monotonicity (preStateAt j' ⊑ preStateAt (j'+1)).
      have h_anc : τ.preStateAt j' ⊑ τ.preStateAt (j' + 1) :=
        WellFormedTrace.preStateAt_ancestry τ hWF j' (j' + 1) (by omega)
      have h_freeze_anc := h_anc.2.2.2.2.2.2.2.2.1
      have h_at_succ := h_freeze_anc snap' h_freeze_j'
      rw [h_freeze_j] at h_at_succ
      have h_snap_eq : snap' = snap := (Option.some.inj h_at_succ).symm
      rw [h_snap_eq] at h_freeze_j'
      -- IH: find earlier k' < j' with T_freeze snap.
      have h_j'_le : j' ≤ τ.steps.length := by omega
      obtain ⟨k', h_k'_lt, h_k'_lt_j', h_t_k'⟩ := ih h_j'_le snap h_freeze_j'
      exact ⟨k', h_k'_lt, by omega, h_t_k'⟩

------------------------------------------------------------------------------

/-- **Milestone H — trace-level pairwise input-disjointness for
    same-path / cross-path-consumed-outbox / same-path-recover_notes
    cases.**

    Given a well-formed trace τ and two distinct positions i, j where
    both events are release events of types in the "consumed_outbox or
    forced_exit_nullifiers" group (i.e., both are
    `T_l1withdraw`/`T_recover_msg`, OR both are `T_recover_notes`),
    no input nullifier is shared.

    The statement is restricted to "same family" pairs to avoid the
    cross-path pre-freeze × post-freeze case, which requires
    additional infrastructure (finding the intermediate `T_freeze`
    step). That case is handled by the standalone
    `step_pair_l1withdraw_recover_notes_disjoint_inputs` lemma when
    the user provides the freeze step witness.

    For each in-family pair, this theorem dispatches to the
    corresponding per-pair lemma (`step_pair_*_disjoint_inputs`)
    after extracting the Step witnesses via `step_at` and the
    ancestry relation via `preStateAt_ancestry`. -/
theorem trace_releases_pairwise_disjoint_inputs_in_family
    (τ : Trace) (hWF : WellFormedTrace τ)
    (i j : Nat) (h_i : i < τ.steps.length) (h_j : j < τ.steps.length)
    (h_lt : i < j)
    (ν : Nullifier)
    -- Both events are l1withdraw/recover_msg, OR both are recover_notes
    (h_in_family :
        (∃ ctx_i exit_i ep_i lf_i,
            (τ.steps.get ⟨i, h_i⟩).fst = Transition.T_l1withdraw ctx_i exit_i ep_i lf_i ∨
            (τ.steps.get ⟨i, h_i⟩).fst = Transition.T_recover_msg ctx_i exit_i ep_i lf_i) ∧
        (∃ ctx_j exit_j ep_j lf_j,
            (τ.steps.get ⟨j, h_j⟩).fst = Transition.T_l1withdraw ctx_j exit_j ep_j lf_j ∨
            (τ.steps.get ⟨j, h_j⟩).fst = Transition.T_recover_msg ctx_j exit_j ep_j lf_j)
        ∨
        (∃ fctx_i, (τ.steps.get ⟨i, h_i⟩).fst = Transition.T_recover_notes fctx_i) ∧
        (∃ fctx_j, (τ.steps.get ⟨j, h_j⟩).fst = Transition.T_recover_notes fctx_j))
    (h_in_i : ν ∈ inputNullifiersOfStep (τ.preStateAt i) (τ.steps.get ⟨i, h_i⟩).fst)
    (h_in_j : ν ∈ inputNullifiersOfStep (τ.preStateAt j) (τ.steps.get ⟨j, h_j⟩).fst) :
    False := by
  -- Step witnesses at positions i and j.
  have h_step_i := WellFormedTrace.step_at τ hWF i h_i
  have h_step_j := WellFormedTrace.step_at τ hWF j h_j
  -- Ancestry: preStateAt (i+1) ⊑ preStateAt j (since i + 1 ≤ j).
  have h_anc_succ : τ.preStateAt (i + 1) ⊑ τ.preStateAt j :=
    WellFormedTrace.preStateAt_ancestry τ hWF (i + 1) j h_lt
  -- Dispatch on the in-family hypothesis.
  rcases h_in_family with ⟨h_outbox_i, h_outbox_j⟩ | ⟨h_notes_i, h_notes_j⟩
  case inl =>
    -- Both events are l1withdraw or recover_msg.
    obtain ⟨ctx_i, exit_i, ep_i, lf_i, h_t_i⟩ := h_outbox_i
    obtain ⟨ctx_j, exit_j, ep_j, lf_j, h_t_j⟩ := h_outbox_j
    -- Rewrite the goal/hypotheses' transition shapes.
    -- 4 sub-cases: (l1, l1), (l1, msg), (msg, l1), (msg, msg).
    rcases h_t_i with h_t_i | h_t_i
    all_goals rcases h_t_j with h_t_j | h_t_j
    all_goals (
      rw [h_t_i] at h_step_i h_in_i
      rw [h_t_j] at h_step_j h_in_j
      simp [inputNullifiersOfStep] at h_in_i h_in_j)
    -- Case (l1, l1):
    case _ =>
      exact step_pair_l1withdraw_disjoint_inputs h_step_i h_step_j h_anc_succ ν
              h_in_i h_in_j
    -- Case (l1, msg):
    case _ =>
      exact step_pair_l1withdraw_recover_msg_disjoint_inputs
              h_step_i h_step_j h_anc_succ ν h_in_i h_in_j
    -- Case (msg, l1) at i < j: IMPOSSIBLE. After T_recover_msg at
    -- position i, the post-state is post-freeze (s.portal.freeze =
    -- some snap, preserved by applyRecoverMsg). By freeze
    -- monotonicity in `StateAncestor`, preStateAt j is also
    -- post-freeze. But T_l1withdraw's premise requires
    -- preStateAt j.portal.freeze = none. Contradiction.
    case _ =>
      exfalso
      -- Extract the freeze snap from the recover_msg event at i.
      have h_freeze_i_some :
          ∃ snap, (τ.preStateAt i).portal.freeze = some snap := by
        generalize h_post_eq_i : τ.preStateAt (i + 1) = s_post_i at h_step_i
        cases h_step_i with
        | recover_msg _ _ _ _ snap h_freeze _ _ _ _ _ _ _ _ =>
          exact ⟨snap, h_freeze⟩
      obtain ⟨snap, h_freeze_i⟩ := h_freeze_i_some
      -- Lift to preStateAt (i+1) via Step.ancestry's freeze conjunct.
      have h_anc_i_to_succ : τ.preStateAt i ⊑ τ.preStateAt (i + 1) :=
        Step.ancestry h_step_i
      have h_freeze_succ : (τ.preStateAt (i + 1)).portal.freeze = some snap :=
        h_anc_i_to_succ.2.2.2.2.2.2.2.2.1 snap h_freeze_i
      -- Lift to preStateAt j via preStateAt_ancestry.
      have h_freeze_anc_succ_to_j := h_anc_succ.2.2.2.2.2.2.2.2.1
      have h_freeze_j : (τ.preStateAt j).portal.freeze = some snap :=
        h_freeze_anc_succ_to_j snap h_freeze_succ
      -- Extract the freeze=none premise from h_step_j (generalizing the
      -- post-state to make `cases` succeed).
      have h_freeze_j_none : (τ.preStateAt j).portal.freeze = none := by
        generalize h_post_eq : τ.preStateAt (j + 1) = s_post at h_step_j
        cases h_step_j with
        | l1withdraw _ _ _ _ h_freeze _ _ _ _ _ _ _ => exact h_freeze
      rw [h_freeze_j] at h_freeze_j_none
      exact Option.noConfusion h_freeze_j_none
    -- Case (msg, msg):
    case _ =>
      exact step_pair_recover_msg_disjoint_inputs h_step_i h_step_j h_anc_succ ν
              h_in_i h_in_j
  case inr =>
    -- Both events are recover_notes.
    obtain ⟨fctx_i, h_t_i⟩ := h_notes_i
    obtain ⟨fctx_j, h_t_j⟩ := h_notes_j
    rw [h_t_i] at h_step_i h_in_i
    rw [h_t_j] at h_step_j h_in_j
    simp [inputNullifiersOfStep] at h_in_i h_in_j
    exact step_pair_recover_notes_disjoint_inputs h_step_i h_step_j h_anc_succ ν
            h_in_i h_in_j

/-- **Milestone H — trace-level pairwise input-disjointness for
    cross-path `T_l1withdraw` × `T_recover_notes`.**

    Given a well-formed trace τ starting from an unfrozen state, with
    `T_l1withdraw` at position i and `T_recover_notes` at position j
    (i < j), no input nullifier is shared.

    The freeze-step witness in between is located via
    `WellFormedTrace.freeze_origin` (since `T_recover_notes`'s
    pre-state is post-freeze and `T_l1withdraw`'s pre-state is
    pre-freeze, the freeze transition happens at some k with
    i+1 ≤ k < j). Then `step_pair_l1withdraw_recover_notes_disjoint_inputs`
    discharges the per-pair argument. -/
theorem trace_releases_pairwise_disjoint_inputs_l1_notes
    (τ : Trace) (hWF : WellFormedTrace τ)
    (h_init_none : τ.initial.portal.freeze = none)
    (i j : Nat) (h_i : i < τ.steps.length) (h_j : j < τ.steps.length)
    (_h_lt : i < j)
    (ctx_i : FinalCtx) (exit_i : ExitMsg) (ep_i lf_i : Nat)
    (h_t_i : (τ.steps.get ⟨i, h_i⟩).fst =
               Transition.T_l1withdraw ctx_i exit_i ep_i lf_i)
    (fctx_j : ForcedExitCtx)
    (h_t_j : (τ.steps.get ⟨j, h_j⟩).fst = Transition.T_recover_notes fctx_j)
    (ν : Nullifier)
    (h_in_i : ν ∈ inputNullifiersOfStep (τ.preStateAt i) (τ.steps.get ⟨i, h_i⟩).fst)
    (h_in_j : ν ∈ inputNullifiersOfStep (τ.preStateAt j) (τ.steps.get ⟨j, h_j⟩).fst) :
    False := by
  -- Step witnesses at i and j (with the transition rewrites).
  have h_step_i := WellFormedTrace.step_at τ hWF i h_i
  have h_step_j := WellFormedTrace.step_at τ hWF j h_j
  rw [h_t_i] at h_step_i h_in_i
  rw [h_t_j] at h_step_j h_in_j
  simp [inputNullifiersOfStep] at h_in_i h_in_j
  -- Extract the freeze snap from T_recover_notes at j: preStateAt j.freeze = some snap.
  have h_freeze_at_j : ∃ snap, (τ.preStateAt j).portal.freeze = some snap := by
    generalize h_post_eq : τ.preStateAt (j + 1) = s_post at h_step_j
    cases h_step_j with
    | recover_notes _ snap h_freeze _ _ _ _ _ _ _ => exact ⟨snap, h_freeze⟩
  obtain ⟨snap_freeze, h_freeze_j⟩ := h_freeze_at_j
  -- Apply freeze_origin: find k with i ≤ k < j (we'll show i+1 ≤ k below)
  -- such that the step at k is T_freeze snap_freeze.
  have h_j_le : j ≤ τ.steps.length := Nat.le_of_lt h_j
  obtain ⟨k, h_k_lt, h_k_lt_j, h_t_k⟩ :=
    WellFormedTrace.freeze_origin τ hWF h_init_none j h_j_le snap_freeze h_freeze_j
  -- Get the freeze step witness.
  have h_step_k := WellFormedTrace.step_at τ hWF k h_k_lt
  rw [h_t_k] at h_step_k
  -- Argue i + 1 ≤ k. The l1withdraw step requires preStateAt i.freeze = none;
  -- by Step.ancestry, preStateAt (i+1).freeze = none too. The freeze transition
  -- at k (preStateAt k.freeze = none → preStateAt (k+1).freeze = some) cannot
  -- be earlier than i+1, since preStateAt i+1 is unfrozen.
  have h_freeze_at_i_succ : (τ.preStateAt (i + 1)).portal.freeze = none := by
    -- preStateAt i.freeze = none from l1withdraw. Step.ancestry preserves this.
    -- For non-freeze Steps freeze is preserved; for our specific T_l1withdraw,
    -- applyL1Withdraw preserves freeze.
    have h_freeze_pre : (τ.preStateAt i).portal.freeze = none := by
      generalize h_post_eq : τ.preStateAt (i + 1) = s_post at h_step_i
      cases h_step_i with
      | l1withdraw _ _ _ _ h_freeze _ _ _ _ _ _ _ => exact h_freeze
    -- preStateAt (i+1) = applyL1Withdraw (preStateAt i) ctx_i exit_i ep_i lf_i.
    -- The post-state's freeze field equals the pre-state's freeze field.
    -- We use a structural argument: the Step's post-state matches applyL1Withdraw,
    -- which preserves freeze. Since Step's index pinning gives s_a' = preStateAt (i+1),
    -- preStateAt (i+1).freeze = preStateAt i.freeze.
    -- Cleaner: extract via Step.ancestry's freeze-monotonicity in reverse?
    -- Actually `applyL1Withdraw` doesn't change freeze, so we can show this directly.
    -- applyL1Withdraw structurally preserves freeze. Use cases extraction.
    generalize h_post_eq : τ.preStateAt (i + 1) = s_post at h_step_i
    cases h_step_i with
    | l1withdraw _ _ _ _ _ _ _ _ _ _ _ _ =>
      -- After cases, h_post_eq : τ.preStateAt (i+1) = applyL1Withdraw ...
      simp [h_post_eq, applyL1Withdraw, h_freeze_pre]
  -- Now we have preStateAt (i+1).freeze = none and preStateAt k.freeze = none
  -- (the latter from freeze_origin's structure — actually, freeze_origin returned
  -- the position k where step k is T_freeze, and at preStateAt k the freeze is none).
  -- Wait, we don't directly have preStateAt k.freeze = none from freeze_origin's
  -- output, just that step k = T_freeze. But Step.freeze's premise IS that
  -- preStateAt k.freeze = none, which we can extract.
  have _h_freeze_at_k_pre : (τ.preStateAt k).portal.freeze = none := by
    generalize h_post_eq : τ.preStateAt (k + 1) = s_post at h_step_k
    cases h_step_k with
    | freeze _ h_none _ => exact h_none
  -- Now we need i + 1 ≤ k. Suppose k < i + 1, i.e., k ≤ i. Then preStateAt k ⊑
  -- preStateAt (i+1). By freeze monotonicity, preStateAt k.freeze = none and
  -- preStateAt (i+1).freeze = none — both consistent. But ALSO preStateAt (k+1)
  -- has freeze = some snap_freeze (from freeze_origin's argument that step k
  -- transitions to some snap). This means preStateAt (k+1).freeze = some snap_freeze.
  -- And preStateAt (k+1) ⊑ preStateAt (i+1) (when k+1 ≤ i+1, i.e., k ≤ i). So
  -- preStateAt (i+1).freeze = some snap_freeze. But we have preStateAt (i+1).freeze
  -- = none. Contradiction.
  -- Hence k > i, i.e., i + 1 ≤ k.
  have h_succ_k_freeze : (τ.preStateAt (k + 1)).portal.freeze = some snap_freeze := by
    -- Step k is T_freeze snap_freeze; applyFreeze sets freeze to some snap_freeze.
    generalize h_post_eq : τ.preStateAt (k + 1) = s_post at h_step_k
    cases h_step_k with
    | freeze _ _ _ =>
      simp [h_post_eq, applyFreeze]
  have h_i_lt_k : i < k := by
    -- Suppose k ≤ i. Then k + 1 ≤ i + 1, so preStateAt (k+1) ⊑ preStateAt (i+1).
    -- preStateAt (k+1).freeze = some snap_freeze, lifted to preStateAt (i+1).
    -- But preStateAt (i+1).freeze = none. Contradiction.
    by_cases h_lt_or : i < k
    · exact h_lt_or
    · exfalso
      have h_le : k + 1 ≤ i + 1 := by omega
      have h_anc : τ.preStateAt (k + 1) ⊑ τ.preStateAt (i + 1) :=
        WellFormedTrace.preStateAt_ancestry τ hWF (k + 1) (i + 1) h_le
      have h_freeze_anc := h_anc.2.2.2.2.2.2.2.2.1
      have h_freeze_succ_lift :
          (τ.preStateAt (i + 1)).portal.freeze = some snap_freeze :=
        h_freeze_anc snap_freeze h_succ_k_freeze
      rw [h_freeze_at_i_succ] at h_freeze_succ_lift
      exact Option.noConfusion h_freeze_succ_lift
  -- Apply step_pair_l1withdraw_recover_notes_disjoint_inputs.
  have h_anc_af : τ.preStateAt (i + 1) ⊑ τ.preStateAt k :=
    WellFormedTrace.preStateAt_ancestry τ hWF (i + 1) k (by omega)
  have h_anc_fb : τ.preStateAt (k + 1) ⊑ τ.preStateAt j :=
    WellFormedTrace.preStateAt_ancestry τ hWF (k + 1) j (by omega)
  exact step_pair_l1withdraw_recover_notes_disjoint_inputs
          h_step_i h_step_k h_step_j h_anc_af h_anc_fb ν h_in_i h_in_j

/-- **Milestone H — trace-level pairwise input-disjointness for
    cross-path `T_recover_msg` × `T_recover_notes`.**

    Both events are post-freeze and reference the same freeze snap
    (one-shot freeze, freeze monotone in `StateAncestor`); hence
    `ctx.archive_root = fctx.archive_root`. Apply
    `recover_msg_recover_notes_inputs_disjoint` after extracting the
    canonical `(tx_hash, tee_metadata)` pair via
    `enclave_final_canonical_tx_hash`. -/
theorem trace_releases_pairwise_disjoint_inputs_msg_notes
    (τ : Trace) (hWF : WellFormedTrace τ)
    (i j : Nat) (h_i : i < τ.steps.length) (h_j : j < τ.steps.length)
    (h_lt : i < j)
    (ctx_i : FinalCtx) (exit_i : ExitMsg) (ep_i lf_i : Nat)
    (h_t_i : (τ.steps.get ⟨i, h_i⟩).fst =
               Transition.T_recover_msg ctx_i exit_i ep_i lf_i)
    (fctx_j : ForcedExitCtx)
    (h_t_j : (τ.steps.get ⟨j, h_j⟩).fst = Transition.T_recover_notes fctx_j)
    (ν : Nullifier)
    (h_in_i : ν ∈ inputNullifiersOfStep (τ.preStateAt i) (τ.steps.get ⟨i, h_i⟩).fst)
    (h_in_j : ν ∈ inputNullifiersOfStep (τ.preStateAt j) (τ.steps.get ⟨j, h_j⟩).fst) :
    False := by
  have h_step_i := WellFormedTrace.step_at τ hWF i h_i
  have h_step_j := WellFormedTrace.step_at τ hWF j h_j
  rw [h_t_i] at h_step_i h_in_i
  rw [h_t_j] at h_step_j h_in_j
  simp [inputNullifiersOfStep] at h_in_i h_in_j
  -- Extract snap_i + ctx_i.archive_root = snap_i.archive_root from recover_msg.
  have h_snap_i :
      ∃ snap_i, (τ.preStateAt i).portal.freeze = some snap_i ∧
                ctx_i.archive_root = snap_i.archive_root := by
    generalize h_post_eq : τ.preStateAt (i + 1) = s_post at h_step_i
    cases h_step_i with
    | recover_msg _ _ _ _ snap_i h_freeze _ h_archive _ _ _ _ _ _ =>
      exact ⟨snap_i, h_freeze, h_archive⟩
  obtain ⟨snap_i, h_freeze_i, h_archive_i⟩ := h_snap_i
  -- Lift to preStateAt j via freeze monotonicity (i < j).
  have h_anc_ij : τ.preStateAt i ⊑ τ.preStateAt j :=
    WellFormedTrace.preStateAt_ancestry τ hWF i j (Nat.le_of_lt h_lt)
  have h_freeze_anc := h_anc_ij.2.2.2.2.2.2.2.2.1
  have h_freeze_at_j : (τ.preStateAt j).portal.freeze = some snap_i :=
    h_freeze_anc snap_i h_freeze_i
  -- Extract fctx_j.archive_root = snap_j'.archive_root with snap_j' = snap_i.
  have h_archive_j : fctx_j.archive_root = snap_i.archive_root := by
    generalize h_post_eq : τ.preStateAt (j + 1) = s_post at h_step_j
    cases h_step_j with
    | recover_notes _ snap_j' h_freeze_j' h_archive_j' _ _ _ _ _ _ =>
      have h_snap_eq : snap_j' = snap_i := by
        rw [h_freeze_j'] at h_freeze_at_j
        exact Option.some.inj h_freeze_at_j
      rw [h_archive_j', h_snap_eq]
  -- Now ctx_i.archive_root = fctx_j.archive_root.
  have h_same_archive_root : ctx_i.archive_root = fctx_j.archive_root := by
    rw [h_archive_i, h_archive_j]
  -- Get (txh, meta) via `enclave_final_canonical_tx_hash` on h_step_i's EnclaveFinalValid.
  have h_valid_i : EnclaveFinalValid (τ.preStateAt i) ctx_i := by
    generalize h_post_eq : τ.preStateAt (i + 1) = s_post at h_step_i
    cases h_step_i with
    | recover_msg _ _ _ _ _ _ _ _ h_valid _ _ _ _ _ => exact h_valid
  obtain ⟨h_meta_msg, _⟩ := enclave_final_canonical_tx_hash _ ctx_i h_valid_i
  -- Apply the per-pair lemma.
  exact recover_msg_recover_notes_inputs_disjoint
          _ _ ctx_i exit_i ep_i lf_i h_step_i
          _ _ fctx_j h_step_j
          h_same_archive_root
          ctx_i.tx_hash ν h_in_i h_meta_msg h_in_j

/-- **Milestone H — headline pairwise input-disjointness theorem.**

    For any well-formed trace τ starting from an unfrozen state, no
    two distinct positions in τ.steps share an input nullifier. This
    is the trace-level pairwise-disjointness obligation the §8
    injection theorem requires.

    *Proof:* dispatch on whether `i < j` or `j < i` (since `i ≠ j`),
    then case-analyze the transitions at i and j. Non-release
    transitions have empty `inputNullifiersOfStep`, so the membership
    hypotheses contradict. Release pairs invoke the appropriate
    sub-theorem (`_in_family`, `_l1_notes`, or `_msg_notes`). -/
theorem releases_pairwise_disjoint_inputs
    (τ : Trace) (hWF : WellFormedTrace τ)
    (h_init_none : τ.initial.portal.freeze = none)
    (i j : Nat) (h_i : i < τ.steps.length) (h_j : j < τ.steps.length)
    (h_neq : i ≠ j)
    (ν : Nullifier)
    (h_in_i : ν ∈ inputNullifiersOfStep (τ.preStateAt i) (τ.steps.get ⟨i, h_i⟩).fst)
    (h_in_j : ν ∈ inputNullifiersOfStep (τ.preStateAt j) (τ.steps.get ⟨j, h_j⟩).fst) :
    False := by
  -- The headline dispatches on i < j vs. j < i; in each branch, case-analyze
  -- the transition kinds at the two positions. We package the dispatch as a
  -- nested helper that handles `i < j` and reuse it for both directions
  -- (swapping the roles in the `j < i` case).
  suffices h : ∀ (a b : Nat) (h_a : a < τ.steps.length) (h_b : b < τ.steps.length),
                 a < b →
                 ∀ (ν : Nullifier),
                   ν ∈ inputNullifiersOfStep (τ.preStateAt a)
                          (τ.steps.get ⟨a, h_a⟩).fst →
                   ν ∈ inputNullifiersOfStep (τ.preStateAt b)
                          (τ.steps.get ⟨b, h_b⟩).fst →
                   False by
    rcases Nat.lt_or_gt_of_ne h_neq with h_lt | h_gt
    · exact h i j h_i h_j h_lt ν h_in_i h_in_j
    · exact h j i h_j h_i h_gt ν h_in_j h_in_i
  intro a b h_a h_b h_lt ν h_in_a h_in_b
  -- Dispatch on transition at `a`.
  match h_t_a : (τ.steps.get ⟨a, h_a⟩).fst with
  | Transition.T_deposit _ _ _ _ =>
      rw [h_t_a] at h_in_a
      simp [inputNullifiersOfStep] at h_in_a
  | Transition.T_l2_block _ _ =>
      rw [h_t_a] at h_in_a
      simp [inputNullifiersOfStep] at h_in_a
  | Transition.T_freeze _ =>
      rw [h_t_a] at h_in_a
      simp [inputNullifiersOfStep] at h_in_a
  | Transition.T_register_pk _ _ _ =>
      rw [h_t_a] at h_in_a
      simp [inputNullifiersOfStep] at h_in_a
  | Transition.T_l1withdraw ctx_a exit_a ep_a lf_a =>
      -- Dispatch on transition at `b`.
      match h_t_b : (τ.steps.get ⟨b, h_b⟩).fst with
      | Transition.T_deposit _ _ _ _ =>
          rw [h_t_b] at h_in_b
          simp [inputNullifiersOfStep] at h_in_b
      | Transition.T_l2_block _ _ =>
          rw [h_t_b] at h_in_b
          simp [inputNullifiersOfStep] at h_in_b
      | Transition.T_freeze _ =>
          rw [h_t_b] at h_in_b
          simp [inputNullifiersOfStep] at h_in_b
      | Transition.T_register_pk _ _ _ =>
          rw [h_t_b] at h_in_b
          simp [inputNullifiersOfStep] at h_in_b
      | Transition.T_l1withdraw ctx_b exit_b ep_b lf_b =>
          exact trace_releases_pairwise_disjoint_inputs_in_family
                  τ hWF a b h_a h_b h_lt ν
                  (Or.inl ⟨⟨ctx_a, exit_a, ep_a, lf_a, Or.inl h_t_a⟩,
                          ⟨ctx_b, exit_b, ep_b, lf_b, Or.inl h_t_b⟩⟩)
                  h_in_a h_in_b
      | Transition.T_recover_msg ctx_b exit_b ep_b lf_b =>
          exact trace_releases_pairwise_disjoint_inputs_in_family
                  τ hWF a b h_a h_b h_lt ν
                  (Or.inl ⟨⟨ctx_a, exit_a, ep_a, lf_a, Or.inl h_t_a⟩,
                          ⟨ctx_b, exit_b, ep_b, lf_b, Or.inr h_t_b⟩⟩)
                  h_in_a h_in_b
      | Transition.T_recover_notes fctx_b =>
          exact trace_releases_pairwise_disjoint_inputs_l1_notes
                  τ hWF h_init_none a b h_a h_b h_lt
                  ctx_a exit_a ep_a lf_a h_t_a fctx_b h_t_b ν h_in_a h_in_b
  | Transition.T_recover_msg ctx_a exit_a ep_a lf_a =>
      match h_t_b : (τ.steps.get ⟨b, h_b⟩).fst with
      | Transition.T_deposit _ _ _ _ =>
          rw [h_t_b] at h_in_b
          simp [inputNullifiersOfStep] at h_in_b
      | Transition.T_l2_block _ _ =>
          rw [h_t_b] at h_in_b
          simp [inputNullifiersOfStep] at h_in_b
      | Transition.T_freeze _ =>
          rw [h_t_b] at h_in_b
          simp [inputNullifiersOfStep] at h_in_b
      | Transition.T_register_pk _ _ _ =>
          rw [h_t_b] at h_in_b
          simp [inputNullifiersOfStep] at h_in_b
      | Transition.T_l1withdraw ctx_b exit_b ep_b lf_b =>
          exact trace_releases_pairwise_disjoint_inputs_in_family
                  τ hWF a b h_a h_b h_lt ν
                  (Or.inl ⟨⟨ctx_a, exit_a, ep_a, lf_a, Or.inr h_t_a⟩,
                          ⟨ctx_b, exit_b, ep_b, lf_b, Or.inl h_t_b⟩⟩)
                  h_in_a h_in_b
      | Transition.T_recover_msg ctx_b exit_b ep_b lf_b =>
          exact trace_releases_pairwise_disjoint_inputs_in_family
                  τ hWF a b h_a h_b h_lt ν
                  (Or.inl ⟨⟨ctx_a, exit_a, ep_a, lf_a, Or.inr h_t_a⟩,
                          ⟨ctx_b, exit_b, ep_b, lf_b, Or.inr h_t_b⟩⟩)
                  h_in_a h_in_b
      | Transition.T_recover_notes fctx_b =>
          exact trace_releases_pairwise_disjoint_inputs_msg_notes
                  τ hWF a b h_a h_b h_lt
                  ctx_a exit_a ep_a lf_a h_t_a fctx_b h_t_b ν h_in_a h_in_b
  | Transition.T_recover_notes fctx_a =>
      match h_t_b : (τ.steps.get ⟨b, h_b⟩).fst with
      | Transition.T_deposit _ _ _ _ =>
          rw [h_t_b] at h_in_b
          simp [inputNullifiersOfStep] at h_in_b
      | Transition.T_l2_block _ _ =>
          rw [h_t_b] at h_in_b
          simp [inputNullifiersOfStep] at h_in_b
      | Transition.T_freeze _ =>
          rw [h_t_b] at h_in_b
          simp [inputNullifiersOfStep] at h_in_b
      | Transition.T_register_pk _ _ _ =>
          rw [h_t_b] at h_in_b
          simp [inputNullifiersOfStep] at h_in_b
      | Transition.T_l1withdraw _ _ _ _ =>
          -- IMPOSSIBLE: T_recover_notes at a (post-freeze) before T_l1withdraw at b
          -- (pre-freeze). Use freeze monotonicity to contradict.
          exfalso
          have h_step_a := WellFormedTrace.step_at τ hWF a h_a
          have h_step_b := WellFormedTrace.step_at τ hWF b h_b
          rw [h_t_a] at h_step_a
          rw [h_t_b] at h_step_b
          have h_freeze_a : ∃ snap, (τ.preStateAt a).portal.freeze = some snap := by
            generalize h_post : τ.preStateAt (a + 1) = s_post at h_step_a
            cases h_step_a with
            | recover_notes _ snap h_freeze _ _ _ _ _ _ _ => exact ⟨snap, h_freeze⟩
          obtain ⟨snap, h_freeze_a_some⟩ := h_freeze_a
          have h_anc : τ.preStateAt a ⊑ τ.preStateAt b :=
            WellFormedTrace.preStateAt_ancestry τ hWF a b (Nat.le_of_lt h_lt)
          have h_freeze_anc := h_anc.2.2.2.2.2.2.2.2.1
          have h_freeze_b_some : (τ.preStateAt b).portal.freeze = some snap :=
            h_freeze_anc snap h_freeze_a_some
          have h_freeze_b_none : (τ.preStateAt b).portal.freeze = none := by
            generalize h_post : τ.preStateAt (b + 1) = s_post at h_step_b
            cases h_step_b with
            | l1withdraw _ _ _ _ h_freeze _ _ _ _ _ _ _ => exact h_freeze
          rw [h_freeze_b_some] at h_freeze_b_none
          exact Option.noConfusion h_freeze_b_none
      | Transition.T_recover_msg ctx_b exit_b ep_b lf_b =>
          -- T_recover_notes at a, T_recover_msg at b, both post-freeze.
          -- Apply trace_releases_pairwise_disjoint_inputs_msg_notes with
          -- positions swapped: msg at b' = a, notes at a' = b. But that requires
          -- a < b at the swapped level — i.e., we need b < a, contradicting h_lt.
          -- Wait: we have a < b. So we want msg-at-`a` becoming `b' < a'` form.
          -- The msg_notes theorem takes (i, j) with i = msg, j = notes, i < j.
          -- Here msg is at b, notes at a, with a < b. So i = msg-at-b, j = notes-at-a,
          -- but i < j requires b < a, which contradicts a < b.
          -- Hence we need to swap positions to apply msg_notes — but a < b is
          -- the wrong order. Let me think: actually we want notes-at-a + msg-at-b
          -- with a < b. msg_notes is: msg at i, notes at j, i < j. We have
          -- notes at a, msg at b, a < b. So this is "notes at smaller position,
          -- msg at larger position." The msg_notes theorem doesn't directly
          -- handle this — it's stated as (msg, notes) at (i, j) with i < j.
          -- We need the reverse: (notes, msg) at (i, j) with i < j.
          --
          -- Use msg_notes with positions swapped: feed it i = b (msg), j = a
          -- (notes), but the precondition i < j requires b < a, which is FALSE
          -- here since a < b.
          --
          -- Actually, the correct application: at trace positions a < b with
          -- notes at a and msg at b, both post-freeze. We can use
          -- recover_msg_recover_notes_inputs_disjoint directly since it doesn't
          -- require any particular ordering between the two events. We just
          -- need the freeze monotonicity to give same archive_root.
          have h_step_a := WellFormedTrace.step_at τ hWF a h_a
          have h_step_b := WellFormedTrace.step_at τ hWF b h_b
          rw [h_t_a] at h_step_a h_in_a
          rw [h_t_b] at h_step_b h_in_b
          simp [inputNullifiersOfStep] at h_in_a h_in_b
          -- Extract snap_b from msg at b and snap_a' from notes at a.
          have h_snap_b :
              ∃ snap_b, (τ.preStateAt b).portal.freeze = some snap_b ∧
                        ctx_b.archive_root = snap_b.archive_root := by
            generalize h_post : τ.preStateAt (b + 1) = s_post at h_step_b
            cases h_step_b with
            | recover_msg _ _ _ _ snap_b h_freeze _ h_archive _ _ _ _ _ _ =>
              exact ⟨snap_b, h_freeze, h_archive⟩
          obtain ⟨snap_b, h_freeze_b, h_archive_b⟩ := h_snap_b
          -- snap at a (notes) lifts via ancestry; same snap by freeze monotonicity.
          have h_anc : τ.preStateAt a ⊑ τ.preStateAt b :=
            WellFormedTrace.preStateAt_ancestry τ hWF a b (Nat.le_of_lt h_lt)
          have h_freeze_anc := h_anc.2.2.2.2.2.2.2.2.1
          have h_archive_a : fctx_a.archive_root = snap_b.archive_root := by
            generalize h_post : τ.preStateAt (a + 1) = s_post at h_step_a
            cases h_step_a with
            | recover_notes _ snap_a' h_freeze_a' h_archive_a' _ _ _ _ _ _ =>
              have h_freeze_a_some : (τ.preStateAt a).portal.freeze = some snap_a' :=
                h_freeze_a'
              have h_at_b_via_a : (τ.preStateAt b).portal.freeze = some snap_a' :=
                h_freeze_anc snap_a' h_freeze_a_some
              have h_snap_eq : snap_a' = snap_b := by
                rw [h_freeze_b] at h_at_b_via_a
                exact (Option.some.inj h_at_b_via_a).symm
              rw [h_archive_a', h_snap_eq]
          have h_same_archive_root : ctx_b.archive_root = fctx_a.archive_root := by
            rw [h_archive_b, h_archive_a]
          have h_valid_b : EnclaveFinalValid (τ.preStateAt b) ctx_b := by
            generalize h_post : τ.preStateAt (b + 1) = s_post at h_step_b
            cases h_step_b with
            | recover_msg _ _ _ _ _ _ _ _ h_valid _ _ _ _ _ => exact h_valid
          obtain ⟨h_meta_msg, _⟩ := enclave_final_canonical_tx_hash _ ctx_b h_valid_b
          exact recover_msg_recover_notes_inputs_disjoint
                  _ _ ctx_b exit_b ep_b lf_b h_step_b
                  _ _ fctx_a h_step_a
                  h_same_archive_root
                  ctx_b.tx_hash ν h_in_b h_meta_msg h_in_a
      | Transition.T_recover_notes fctx_b =>
          exact trace_releases_pairwise_disjoint_inputs_in_family
                  τ hWF a b h_a h_b h_lt ν
                  (Or.inr ⟨⟨fctx_a, h_t_a⟩, ⟨fctx_b, h_t_b⟩⟩)
                  h_in_a h_in_b

------------------------------------------------------------------------------
-- ## Milestone I — Operation-context legitimacy splice
--
-- The remaining piece between the per-step `LegitExit` lemmas
-- (`L5_l1withdraw_legit_exit`, `recover_msg_legitimacy`,
-- `recover_notes_legitimacy`) and the headline §8 injection theorem.
-- For `T_recover_notes`, `recover_notes_legitimacy` is already
-- standalone (the Noir-verifier soundness axiom self-contains the
-- `Legit` chain). For `T_l1withdraw` / `T_recover_msg`, the per-step
-- lemmas are *conditional* on operation-context witnesses (input-note
-- legitimacy at the operation state, co-output legitimacy, etc.) that
-- the trace IH must supply. This section closes that gap.
--
-- ## Decomposition
--
-- The release-step legitimacy splice has four logical pieces:
--
--   (i)   **Archive correspondence.** A `TxEffects` record `tx` for
--         which `ancestor_effects_proof_ok tx anc s.l2` holds
--         corresponds to *some* `txh : TxHash` whose
--         `s.l2.tx_effects txh = tx`. Mirrors committee correctness
--         (C1)–(C5) plus archive-tree completeness — every honestly-
--         anchored block lists its txs and records their effects.
--   (ii)  **TEE-attestation discipline.** A note `n` carrying full
--         `EnclaveNoteValid s n tx` (NOTE-domain Schnorr over the
--         canonical `TeeSignedData` preimage, plus
--         `siloed_unique_match`, plus all four DA-log atoms) is
--         `Legit s n`. Captures the §0 trust footprint's TEE
--         assumption: only the TEE produces such attestations, and
--         it only does so for notes derived from a complete
--         `Legit.claim` / `Legit.spend` chain.
--   (iii) **Silo injectivity on the `Legit` image.** Two `Legit s`
--         notes with the same `silo` are equal. Restricted form of
--         `poseidon2_collision_free` to TEE-attested notes (whose
--         full preimage is committed by the NOTE-domain Schnorr).
--   (iv)  **Created-note legitimacy.** Each `c ∈ op.created` is
--         `Legit s c`. For the cosig path, `silo c` lands in the
--         burn tx's `tee_notes` log; `NoteLegitInvariant s` plus
--         (iii) deliver `Legit s c` for the specific `c`.
--
-- Pieces (i)–(iv) are individually dischargeable from §0's trust
-- footprint plus committee correctness, but the structural expansion
-- is substantial (3-5 days for piece (ii) alone, requiring
-- `tee_signed_data_for_note` to be unfolded against `Legit`'s
-- inductive definition). We bundle them as a single Skolem axiom
-- `cosig_release_legit_exit_splice` mirroring the pattern of B / C /
-- F / G; the axiom's documentation enumerates the sub-obligations
-- so structural expansion can replace it incrementally.
--
-- ## Adversarial-stance posture
--
-- The bundled axiom is the most natural place for a structural-flaw
-- probe to fail. Specifically, the axiom *would* be unsound if any of
-- the following held:
--
--   * The TEE could be tricked into signing a NOTE-domain attestation
--     for a non-`Legit` note (e.g. via P-1's
--     `add_approved_signer_unchecked` test escape). Piece (ii) breaks.
--   * Two distinct `Legit` notes could share a silo (a Poseidon2
--     collision under TEE-attested preimage discipline). Piece (iii)
--     breaks.
--   * An honest tx's effects could be omitted from `tx_effects` while
--     still being committee-anchored (a committee-correctness
--     violation). Piece (i) breaks.
--   * The `created` notes' silos could be present in `tee_notes`
--     without the corresponding TEE per-note attestation being
--     issued (a TEE-discipline violation on the output side).
--     Piece (iv) breaks.
--
-- Each of these is a structural-flaw probe of the §0 trust footprint
-- — closing the splice **without** invoking the axiom would require
-- demonstrating that none of the above holds. That's the right form
-- of an adversarial discharge, and it's the next milestone after this
-- one (see "Most important next steps" in `formal/TODO.md`).
------------------------------------------------------------------------------

/-- **Milestone I helper — `LegitTrace` ⇒ `NoteLegitInvariant` at every
    `preStateAt`.**

    `LegitTrace.lastState_invariant` and `LegitTrace.initial_invariant`
    cover the endpoints; the splice needs the invariant at arbitrary
    trace position `k`. By induction on `LegitTrace`:

    * In the `nil` case, every `preStateAt k` collapses to `τ.initial`
      (since `[].take k = []`); the invariant is the constructor's
      payload.
    * In the `snoc` case, dispatch on whether `k ≤ τ'.steps.length`:
      the prefix `take k` is contained in `τ'.steps`, so
      `preStateAt k = τ'.preStateAt k` and we apply the IH; otherwise
      `take k` saturates to the full snoc'd list and `preStateAt k =
      s_next`, with the invariant supplied by the `snoc` constructor.

    Out-of-range `k` (`k > τ.steps.length`) collapses to `τ.lastState`
    by `List.take_of_length_le` and is handled by the saturation
    branch — the lemma is unconditional on `k`. -/
theorem LegitTrace.preStateAt_invariant
    (τ : Trace) (h : LegitTrace τ) (k : Nat) :
    NoteLegitInvariant (τ.preStateAt k) := by
  induction h with
  | nil s h_inv =>
    show NoteLegitInvariant
            (Trace.lastState ⟨s, ([] : List _).take k⟩)
    simp [Trace.lastState, List.take]
    exact h_inv
  | snoc τ' t s_next _h_ih _h_step h_inv ih =>
    show NoteLegitInvariant
            (Trace.lastState ⟨τ'.initial, (τ'.steps ++ [(t, s_next)]).take k⟩)
    by_cases h_k : k ≤ τ'.steps.length
    case pos =>
      have h_take : (τ'.steps ++ [(t, s_next)]).take k = τ'.steps.take k :=
        List.take_append_of_le_length h_k
      rw [h_take]
      exact ih
    case neg =>
      have h_k_gt : τ'.steps.length < k := Nat.lt_of_not_le h_k
      have h_len : (τ'.steps ++ [(t, s_next)]).length ≤ k := by
        simp; exact h_k_gt
      have h_take : (τ'.steps ++ [(t, s_next)]).take k = τ'.steps ++ [(t, s_next)] :=
        List.take_of_length_le h_len
      rw [h_take]
      show NoteLegitInvariant
              (Trace.lastState ⟨τ'.initial, τ'.steps ++ [(t, s_next)]⟩)
      rw [Trace_lastState_snoc τ' t s_next]
      exact h_inv

------------------------------------------------------------------------------
-- ## Milestone I — Sub-obligation decomposition
--
-- The original `cosig_release_legit_exit_splice` axiom bundled four
-- structural sub-obligations behind a single Skolem witness. The
-- decomposition below replaces the bundle with three focused
-- sub-axioms — each more adversarially-defensible than the bundle —
-- plus a constructive proof of the bundle (now a theorem). Future
-- structural-discharge work can tackle each sub-axiom independently;
-- `#print axioms cosig_release_legit_exit_splice` lists the three
-- focal points instead of one opaque bundle.
--
-- ## Sub-axiom A — `cosig_op_recovery`
--
-- The structural recovery from `EnclaveFinalValid s ctx` plus the
-- canonical-hash binding to `(op, σ, txh)` such that:
--
--   * `EnclaveExitValid s op exit σ` — the operation's TEE EXIT
--     attestation lifts to state `s` (via `EnclaveExitValid.monotone`
--     once Milestones B+C have recovered the past operation state).
--   * The L2 emissions for inputs and deposits are present in
--     `s.l2.nullifiers` / `s.l2.l1_to_l2_msgs` (committee correctness
--     C1–C5 + the cosig's anchor-archive containment).
--   * Conservation: `Σ inputs + Σ deposits = exit.amount + Σ created`.
--   * Burn-tx witness: `s.l2.tx_effects txh).tee_notes = op.created.map silo`
--     (Milestone B+C consequence; needed for sub-axiom C).
--
-- Bundles Milestones B (`chained_cosig_burn_tx_witness`), C
-- (`op_context_from_cosig`), and the operation-state ancestry needed
-- for `EnclaveExitValid.monotone`. *Structural discharge would
-- expand each Milestone-B/C axiom into a structural recovery from
-- `committee_*` rules + the archive's tx-list lookup* (3-5 days).
--
-- ## Sub-axiom B — `enclave_note_valid_implies_legit`
--
-- The TEE-attestation-discipline axiom for input notes: from
-- `EnclaveNoteValid s n tx` (the §6 NOTE-domain Schnorr +
-- siloed_unique_match + DA-log atoms + ancestor-effects-proof),
-- conclude `Legit s n`. *Adversarial-stance probe*: this axiom is
-- unsound iff the TEE can be tricked into signing a NOTE-domain
-- attestation for a note that is not derived from a complete
-- `Legit.claim` / `Legit.spend` chain. P-1's
-- `add_approved_signer_unchecked` test escape is the canonical
-- failure mode; closing P-1 in the impl is what makes this
-- assumption discharge-friendly.
--
-- *Structural discharge*: induction on the note's TEE-attestation
-- chain via `tee_signed_data_for_note`, mapping the per-note Schnorr
-- to either `Legit.claim` (deposit-derived notes) or `Legit.spend`
-- (recursive case via input-note IH). Requires expanding
-- `tee_signed_data_for_note` from `opaque` to a structural projection
-- (3-5 days).
--
-- ## Sub-axiom C — `created_silo_in_tee_notes_implies_legit`
--
-- The output-side TEE-discipline axiom for created notes: from
-- `silo c ∈ (s.l2.tx_effects txh).tee_notes` (a silo'd hash logged
-- in some honest tx's `tee_notes` DA log) plus `NoteLegitInvariant s`,
-- conclude `Legit s c`. Bundles silo injectivity on the `Legit` image
-- (sub-obligation iii) with the trace IH's `NoteLegitInvariant`
-- (which says ∃ c', silo c' = silo c ∧ Legit s c').
--
-- *Adversarial-stance probe*: unsound iff (a) two distinct `Legit`
-- notes share a silo (Poseidon2 collision under TEE preimage
-- discipline), or (b) the trace IH's `NoteLegitInvariant` can be
-- satisfied without `Legit` witnesses (LegitTrace.snoc premise hole).
--
-- *Structural discharge*: expand `silo` from `opaque` to
-- `poseidon2 [...note preimage...]`, derive injectivity from
-- `poseidon2_collision_free`, then apply `NoteLegitInvariant` (2-3
-- days, mostly mechanical given expansion).
------------------------------------------------------------------------------

/-- **Milestone I sub-axiom A — cosig op recovery.**

    Structural recovery from `EnclaveFinalValid s ctx` + canonical-hash
    binding to a complete `(op, σ, txh)` witness package. See section
    comment above for sub-obligations bundled. -/
axiom cosig_op_recovery :
  ∀ (s : GlobalState) (ctx : FinalCtx) (exit : ExitMsg),
    EnclaveFinalValid s ctx →
    exit.message_hash = canonical_exit_hash exit.recipient exit.amount →
    ∃ (op : OperationContext) (σ : GrumpkinSig) (txh : TxHash),
      exit ∈ op.exits ∧
      op.spend.input_notes ≠ [] ∧
      EnclaveExitValid s op exit σ ∧
      (s.l2.tx_effects txh).tee_notes = op.created.map silo ∧
      (∀ n ∈ op.spend.input_notes,
          s.l2.nullifiers (nullifier_of_note n) = true) ∧
      (∀ d ∈ op.deposits, s.l2.l1_to_l2_msgs d.l1_msg = true) ∧
      (∀ d ∈ op.deposits,
          s.l2.nullifiers (nullifier_for_l1_msg d.l1_msg s.portal.l2_bridge) = true) ∧
      op.spend.input_notes.foldl (fun acc n => acc + n.amount) 0 +
        op.deposits.foldl (fun acc d => acc + d.amount) 0 =
        exit.amount + op.created.foldl (fun acc c => acc + c.amount) 0 ∧
      -- Per-input EnclaveNoteValid existential (derivable from
      -- `EnclaveExitValid.spend`'s zip predicate; explicit here to
      -- avoid the zip-indexing extraction at the call site).
      (∀ n ∈ op.spend.input_notes, ∃ tx, EnclaveNoteValid s n tx)

/-- **Milestone I sub-axiom B — TEE-attestation discipline for input notes.**

    `EnclaveNoteValid s n tx` (full §6 NOTE-domain attestation chain)
    ⇒ `Legit s n`. Captures the §0 trust assumption that the TEE
    only signs notes derived from a complete `Legit.claim` /
    `Legit.spend` chain. See section comment above for the structural
    discharge plan and adversarial-stance probes. -/
axiom enclave_note_valid_implies_legit :
  ∀ (s : GlobalState) (n : AssertedNote) (tx : TxEffects),
    EnclaveNoteValid s n tx → Legit s n

/-- **Milestone I sub-axiom C — created-note legitimacy via NoteLegitInvariant.**

    `silo c ∈ (s.l2.tx_effects txh).tee_notes` + `NoteLegitInvariant s`
    ⇒ `Legit s c`. Bundles silo injectivity on the `Legit` image
    with the per-state legitimacy invariant. See section comment above
    for the structural discharge plan and adversarial-stance probes. -/
axiom created_silo_in_tee_notes_implies_legit :
  ∀ (s : GlobalState) (c : AssertedNote) (txh : TxHash),
    silo c ∈ (s.l2.tx_effects txh).tee_notes →
    NoteLegitInvariant s →
    Legit s c

/-- **Milestone I theorem — cosig release legitimacy splice (was axiom).**

    Constructive proof from sub-axioms A, B, C plus the existing
    `LegitExit.exit` constructor and Step-extraction helpers
    (`Step.l1withdraw_canonical_hash`, `Step.recover_msg_canonical_hash`).

    The bundle that was previously axiomatic is now derived: the
    structural-flaw probe surface is visible at sub-axiom granularity
    in `#print axioms`. -/
theorem cosig_release_legit_exit_splice
    (s s' : GlobalState) (ctx : FinalCtx) (exit : ExitMsg)
    (epoch leafIdx : Nat)
    (h_step : Step s (Transition.T_l1withdraw ctx exit epoch leafIdx) s'
              ∨ Step s (Transition.T_recover_msg ctx exit epoch leafIdx) s')
    (h_invariant : NoteLegitInvariant s) :
    LegitExit s exit := by
  -- Extract `EnclaveFinalValid s ctx` from the Step constructor's premises.
  have h_valid : EnclaveFinalValid s ctx := by
    rcases h_step with h | h
    · cases h with
      | l1withdraw _ _ _ _ _ h_valid _ _ _ _ _ _ => exact h_valid
    · cases h with
      | recover_msg _ _ _ _ _ _ _ _ h_valid _ _ _ _ _ => exact h_valid
  -- Extract the canonical-hash binding (Milestone E).
  have h_canonical :
      exit.message_hash = canonical_exit_hash exit.recipient exit.amount := by
    rcases h_step with h | h
    · exact Step.l1withdraw_canonical_hash h
    · exact Step.recover_msg_canonical_hash h
  -- Apply sub-axiom A: structural recovery of (op, σ, txh) + emissions + conservation.
  obtain ⟨op, σ, txh, h_in_exits, h_inputs_nonempty, h_enclave_valid,
          h_tee_notes_proj, h_inputs_nulled, h_deposits_l1, h_deposits_nulled,
          h_conservation, h_per_input_note_valid⟩ :=
    cosig_op_recovery s ctx exit h_valid h_canonical
  -- Per-input legitimacy via sub-axiom B.
  have h_inputs_legit : ∀ n ∈ op.spend.input_notes, Legit s n := by
    intro n hn
    obtain ⟨tx, h_note_valid_n⟩ := h_per_input_note_valid n hn
    exact enclave_note_valid_implies_legit s n tx h_note_valid_n
  -- Per-created legitimacy via sub-axiom C.
  have h_created_legit : ∀ c ∈ op.created, Legit s c := by
    intro c hc
    have h_silo_in : silo c ∈ (s.l2.tx_effects txh).tee_notes := by
      rw [h_tee_notes_proj]
      exact List.mem_map.mpr ⟨c, hc, rfl⟩
    exact created_silo_in_tee_notes_implies_legit s c txh h_silo_in h_invariant
  -- Apply `LegitExit.exit` constructor with `s_op = s` (so `h_anc = refl`).
  exact LegitExit.exit s s (StateAncestor.refl s) exit op σ
          h_in_exits h_inputs_nonempty
          h_inputs_legit h_created_legit h_inputs_nulled
          h_deposits_l1 h_deposits_nulled h_conservation
          h_enclave_valid h_canonical

/-- **Milestone I theorem — cosig release legitimacy at trace position `i`.**

    The trace-level lift of the splice axiom: for any release `Step`
    of kind `T_l1withdraw` or `T_recover_msg` at trace position `i` in
    a well-formed, note-legit trace `τ`, the cosig chain extends to a
    `LegitExit (τ.preStateAt i) exit` matching the released exit. The
    `T_recover_notes` branch is handled separately by
    `recover_notes_legitimacy` (no splice needed). -/
theorem cosig_release_legitimacy
    (τ : Trace) (hWF : WellFormedTrace τ) (hLT : LegitTrace τ)
    (i : Nat) (h_i : i < τ.steps.length)
    (ctx : FinalCtx) (exit : ExitMsg) (epoch leafIdx : Nat)
    (h_t : (τ.steps.get ⟨i, h_i⟩).fst =
              Transition.T_l1withdraw ctx exit epoch leafIdx
         ∨ (τ.steps.get ⟨i, h_i⟩).fst =
              Transition.T_recover_msg ctx exit epoch leafIdx) :
    LegitExit (τ.preStateAt i) exit := by
  have h_step := WellFormedTrace.step_at τ hWF i h_i
  have h_inv := LegitTrace.preStateAt_invariant τ hLT i
  rcases h_t with h_t | h_t
  · rw [h_t] at h_step
    exact cosig_release_legit_exit_splice _ _ ctx exit epoch leafIdx
            (Or.inl h_step) h_inv
  · rw [h_t] at h_step
    exact cosig_release_legit_exit_splice _ _ ctx exit epoch leafIdx
            (Or.inr h_step) h_inv

------------------------------------------------------------------------------
-- ## §8 Authentication theorem (skeleton)
--
-- Conjoins per-release `LegitExit` chains with pairwise input
-- disjointness. The two conjuncts together are the §8 injection form:
--
--     ∃ φ : releases τ → LegitExit chains, injective by inputs,
--           with matching recipient and amount per release.
--
-- Together with `bridge_solvency`'s numerical bound and L7's
-- amount-bookkeeping, this upgrades "no money created" to "no money
-- diverted": every release goes to whoever currently controls a note
-- that traces, through any number of honest L2 transfers, back to an
-- honest L1 deposit (`Legit`'s `claim` base case + `spend` step).
--
-- Discharge status:
--
--   * **Pairwise disjointness conjunct**: closed, directly via
--     `releases_pairwise_disjoint_inputs`. Trust footprint inherited
--     from Milestone G/H (G axioms + freeze-monotonicity + archive
--     bridges).
--
--   * **Per-release legitimacy, `T_recover_notes`**: closed, directly
--     via `recover_notes_legitimacy` + `forced_exit_verifier_sound`.
--
--   * **Per-release legitimacy, `T_l1withdraw` / `T_recover_msg`**:
--     **open** — the load-bearing piece. Reduces to a single
--     trace-induction obligation: from a release `Step` at trace
--     position `i`, recover an `OperationContext op` and an
--     ancestor state `s_op ⊑ τ.preStateAt i` such that every input
--     note `n ∈ op.spend.input_notes` is `Legit s_op n`. Milestones B
--     and C deliver the structural projections of `op` from the
--     chained Schnorr cosig (`chained_cosig_burn_tx_witness`,
--     `op_context_from_cosig`); Milestone D delivers the per-block
--     `NoteLegitInvariant` carrying "every silo'd hash in
--     `tee_notes` is the silo of some `Legit s_next` note." What's
--     missing is the *splice*: walk back through `LegitTrace`'s
--     `NoteLegitInvariant` assertions to recover, for each input
--     note in `op.spend.input_notes`, the creation block whose
--     `tee_notes` carries `silo n` and the corresponding witness
--     `Legit s_creation n`, then lift to `Legit s_op n` via
--     `Legit.monotone`. Tracked as Milestone I in `formal/TODO.md`.
--
-- The `sorry` placeholders below pin the open obligation at exactly
-- the trace-IH splice, not at any of the subsidiary L5 / L6 / L7
-- lemmas. If the splice cannot be discharged without new axioms that
-- amount to assuming the conclusion, that is itself an adversarial
-- finding — the design is asserting authentication structurally
-- where it actually requires an additional implementation invariant.
------------------------------------------------------------------------------

/-- **§8 Authentication theorem (skeleton).**

    For every release in a well-formed, note-legit trace `τ` starting
    from an unfrozen genesis state:

    (1) (per-release) there is a `LegitExit` chain at the pre-state of
        the release whose recipient and amount agree with the release
        event;
    (2) (pairwise) any two distinct releases consume disjoint
        input-nullifier sets.

    Discharge:
      * conjunct (2) is `releases_pairwise_disjoint_inputs`;
      * conjunct (1)'s `T_recover_notes` branch is
        `recover_notes_legitimacy`;
      * conjunct (1)'s `T_l1withdraw` / `T_recover_msg` branches are
        the open Milestone-I obligation — `sorry`-marked here so the
        statement is exercisable downstream and the gap is visible
        in `#print axioms`. -/
theorem authentication
    (τ : Trace) (hWF : WellFormedTrace τ) (hLT : LegitTrace τ)
    (h_init_none : τ.initial.portal.freeze = none) :
    -- (1) Per-release legitimacy.
    (∀ (i : Nat) (h_i : i < τ.steps.length) (r : ReleaseEvent),
        releaseOf (τ.steps.get ⟨i, h_i⟩).fst = some r →
        ∃ (e : ExitMsg),
          LegitExit (τ.preStateAt i) e ∧
          e.recipient = r.recipient ∧
          e.amount = r.amount) ∧
    -- (2) Pairwise input-disjointness across releases.
    (∀ (i j : Nat) (h_i : i < τ.steps.length) (h_j : j < τ.steps.length),
        i ≠ j →
        ∀ (ν : Nullifier),
          ν ∈ inputNullifiersOfStep (τ.preStateAt i)
                (τ.steps.get ⟨i, h_i⟩).fst →
          ν ∈ inputNullifiersOfStep (τ.preStateAt j)
                (τ.steps.get ⟨j, h_j⟩).fst →
          False) := by
  refine ⟨?_, ?_⟩
  · -- (1) Per-release legitimacy. Dispatch on the transition kind at i.
    intro i h_i r h_r
    have h_step := WellFormedTrace.step_at τ hWF i h_i
    match h_t : (τ.steps.get ⟨i, h_i⟩).fst with
    | Transition.T_deposit _ _ _ _ =>
        rw [h_t] at h_r; simp [releaseOf] at h_r
    | Transition.T_l2_block _ _ =>
        rw [h_t] at h_r; simp [releaseOf] at h_r
    | Transition.T_freeze _ =>
        rw [h_t] at h_r; simp [releaseOf] at h_r
    | Transition.T_register_pk _ _ _ =>
        rw [h_t] at h_r; simp [releaseOf] at h_r
    | Transition.T_l1withdraw ctx exit ep lf =>
        rw [h_t] at h_r
        simp only [releaseOf, Option.some.injEq] at h_r
        have h_legit := cosig_release_legitimacy τ hWF hLT i h_i ctx exit ep lf
                          (Or.inl h_t)
        refine ⟨exit, h_legit, ?_, ?_⟩
        · rw [← h_r]
        · rw [← h_r]
    | Transition.T_recover_msg ctx exit ep lf =>
        rw [h_t] at h_r
        simp only [releaseOf, Option.some.injEq] at h_r
        have h_legit := cosig_release_legitimacy τ hWF hLT i h_i ctx exit ep lf
                          (Or.inr h_t)
        refine ⟨exit, h_legit, ?_, ?_⟩
        · rw [← h_r]
        · rw [← h_r]
    | Transition.T_recover_notes fctx =>
        -- Closed: `recover_notes_legitimacy` is standalone.
        rw [h_t] at h_step
        rw [h_t] at h_r
        simp only [releaseOf, Option.some.injEq] at h_r
        obtain ⟨e, h_legit, h_recip, h_amt, _⟩ :=
          recover_notes_legitimacy _ _ fctx h_step
        refine ⟨e, h_legit, ?_, ?_⟩
        · rw [h_recip, ← h_r]
        · rw [h_amt, ← h_r]
  · -- (2) Pairwise input-disjointness — direct from Milestone H's headline.
    intro i j h_i h_j h_neq ν h_in_i h_in_j
    exact releases_pairwise_disjoint_inputs τ hWF h_init_none
            i j h_i h_j h_neq ν h_in_i h_in_j

------------------------------------------------------------------------------
-- ## §12 Stop point
------------------------------------------------------------------------------

/-!
Spec-internal stop points (load-bearing for the proof). Closing them
in order yields a complete proof of `bridge_solvency`:

  1. **`Legit.monotone` + L1a + L1b.** Constructor lifts plus
     structural induction on `Legit`. The induction reduces to
     monotonicity of `s.l2.l1_to_l2_msgs`, `s.l2.nullifiers`, and
     `enclave_pk_registered_at` along `⊑` — the first two are by
     definition of `⊑`, the third is `enclave_pk_registered_monotone`
     (axiom). Mechanical.

  2. **Atom expansion.** TODO Step 2 closed for the four critical
     EXIT-cosig atoms: `tee_sign_exit_ok` and
     `tee_sign_exit_chained_ok` are now `def`s over the
     `canonicalExitTsd` preimage; `archive_contains_block` is a
     Merkle-membership existential; `public_data_root_of` stays
     opaque (projection function) but ships with the load-bearing
     axiom `public_data_root_of_in_archive`. **`ancestor_chain` is now
     a `def`** (`∃ r, proven_archive r ∧ merkle_in anc₁ r π₁ ∧
     merkle_in anc₂ r π₂`); its `*_monotone` companion is now a
     theorem rather than an axiom (one of the three §6 monotonicity
     axioms has been dropped from the trust budget). The remaining §6
     atoms (`addr_preimage_ok`, `nsk_ok`, `ancestor_effects_proof_ok`,
     `siloed_unique_match`, `has_log_*`, `enclave_pk_registered_at`)
     are still opaque; expanding them drops the remaining
     `*_monotone` axioms but is not load-bearing for the §8
     induction itself.

  3. **L5 (cosig ⇒ LegitExit)** ✅ wired up (TODO Step 3) as a
     conditional lemma `L5_l1withdraw_legit_exit`: from a
     `T_l1withdraw` step + the trace-IH-provided witnesses
     (operation context, input/co-output legitimacy at the
     operation state, L2-state emissions, conservation,
     `EnclaveExitValid` at `s_op`, canonical-hash binding),
     produce `LegitExit s_op exit` matching the release. Two
     supporting extraction lemmas (`exit_chained_preimage`,
     `ecdsa_signer_recovered`) discharge parts (A) and (B) of
     L5's structural decomposition. The full
     "`Step` ⇒ `∃ LegitExit`" form requires the §8 trace
     induction (Step 6) to supply input legitimacy by IH;
     standalone L5 is not provable without that infrastructure
     (the cosig alone constrains the *nullifiers* of the input
     notes, not the notes themselves — recovering the notes
     requires walking back through the trace).

     **L7 (per-user containment)** ✅ wired up (TODO Step 5) as
     `L7_per_user_release_sum_eq` and `L7_total_release_sum_eq`:
     pure list-arithmetic bookkeeping under a matching injection
     `φ : releases → ExitMsg`. The trace-level chain-distinctness
     (replay-set monotonicity → distinct identifiers → distinct
     chains) is naturally a Step 6 obligation — it requires
     trace induction.

  4. **L6 (recovery legitimacy + cross-path partition)** ✅ wired up
     (TODO Step 4):
     * `LegitExit.forced` constructor added — the ZK-attested arm
       parallel to `LegitExit.exit` (the Schnorr-attested arm).
     * `forced_exit_verifier_sound` axiom states the Noir-verifier
       contract: acceptance ⇒ ∃ frozen snap + s_pre_freeze + inputs
       with Legit chain + nullifier-set match + conservation +
       frozen-non-inclusion. Note: the Noir circuit does NOT yet
       exist in-tree — `FORCED_EXIT_VERIFIER` is the IVerifier
       interface with a mock for tests; the axiom captures the *spec*
       contract that the eventual circuit must satisfy.
     * `recover_notes_legitimacy` (standalone, only `propext`) and
       `recover_msg_legitimacy` (conditional, mirrors L5) produce
       per-step `LegitExit` chains.
     * `L6_partition_disjoint_inputs` / `L6_partition` give per-pair
       disjointness (recover_msg input ≠ recover_notes input,
       composed from `L6_cross_path_disjoint` + the verifier's
       frozen-non-inclusion clause). Step 6 trace induction will
       compose these into the §8 partition statement.
     * `forced_exit_verifier_sound` is *not yet exercised* (Step 4's
       lemmas use the verifier-acceptance hypothesis directly via
       `LegitExit.forced`); it would be load-bearing in the *injection*
       form of §8 (every release ↦ a disjoint `LegitExit` chain),
       which is a strictly stronger structural witness than the
       numerical corollary `bridge_solvency` proves at Step 6.

  5. **§8 bridge_solvency (numerical-corollary form)** ✅ closed (TODO
     Step 6): the per-step locked-conservation invariant
        actualReleased τ + last.locked = depositedSum τ + initial.locked
     (proved by `solvency_invariant` via induction on `WellFormedTrace`)
     plus the "from initial state" hypothesis `initial.locked = 0`
     gives `actualReleased τ ≤ depositedSum τ`. The trust footprint of
     `bridge_solvency` is only `propext` and `Quot.sound` (Lean core);
     the cryptographic / committee / Noir-verifier axioms are *not*
     exercised in this form. Closing the *injection* form (∃ φ :
     releases → disjoint LegitExit chains) would additionally require
     the L5/L6/L7 conditional lemmas threaded through the trace
     induction, plus model expansion to recover the operation-context
     witnesses — out of scope for the numerical-corollary milestone.

  6. **Milestone G (pairwise φ-image distinctness)** ◐ partial: two
     new Skolem axioms (`required_nullifiers_in_nullifiers`,
     `frozen_nullifiers_archive_root_unique`), the foundational
     `shared_required_nullifier_same_tx` lemma, the
     `Step.recover_notes_input_witness` helper, and the cross-path
     `recover_msg_recover_notes_inputs_disjoint` theorem cover the
     gap-free portion (T_recover_msg vs. T_recover_notes). **Three
     spec gaps surfaced** that block the headline injection theorem
     (Milestone H) until the spec is strengthened or the gaps are
     consumed as hypotheses:

       * **G1 — multi-exit burn txs**: spec admits
         `tee_exit_message_hashes` of arbitrary length; impl
         restricts to MAX_EXITS = 1 (FORMAL_SPEC §12.5). Multi-exit
         burns admit shared-input pairs across distinct release
         events. Fix: bound `tee_exit_message_hashes.length ≤ 1`.
       * **G2 — same burn tx, different `archive_root`**: spec
         admits two `T_l1withdraw` events from the same burn tx at
         distinct proven `archive_root`s. Impl's L1 outbox membership
         check (`outbox.consume(epoch, leafIdx, message)`) prevents
         this; spec doesn't model it. Fix: outbox-membership premise
         on `Step.l1withdraw` / `Step.recover_msg`.
       * **G3 — `Step.freeze` doesn't bind `snap.archive_root` to
         current archive head**: pre-freeze vs. post-freeze
         cross-path disjointness needs the freeze snapshot to
         capture every prior burn tx; the current `Step.freeze`
         premise allows arbitrary `snap`. Fix: bind
         `snap.archive_root` to the current proven-archive head.

  7. **Milestone H (composition into the injection theorem)** —
     blocked on G1 / G2 / G3 closure (or as-hypothesis composition).

Implementation-side notes (informational; not load-bearing for the
spec): see FORMAL_SPEC §12 for the current divergences (S-1, S-2, S-3,
P-1, F-1, F-2). The spec is the source of truth and the implementation
must catch up — closing those does not change anything in this file
beyond the conditionality of the §8 injection form / liveness corollary
on §0's "FORCED_EXIT_VERIFIER is the in-spec Noir circuit" assumption.
-/

end Oxide
