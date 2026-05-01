# Oxide Formal Verification TODO

## Stance: adversarial verification, not validation

The point of this exercise is to **try to break the Oxide design**. We
are not building a rubber stamp; we are looking for soundness gaps. The
Lean proof effort is the most rigorous form of adversarial review
available — every step that goes through forecloses one class of
attack, and every step that *fails to go through* is a discovery.

A proof obligation that resists discharge is a result. Specifically,
when working any milestone:

- **Stop and flag** if a sub-goal is unprovable from the available
  axioms, and the only path to closing it requires adding an axiom that
  essentially assumes what we want to prove (a circular axiom) or
  contradicts something else in the model.
- **Stop and flag** if the proof structure forces a non-obvious
  hypothesis on the spec — that hypothesis is a hidden requirement the
  design depends on, and it should be made explicit.
- **Stop and flag** if the implementation (in `yarn-project/` /
  `noir-projects/` / `l1-contracts/`) diverges from the spec in a way
  that breaks an assumed invariant. FORMAL_SPEC §12 lists the known
  divergences (S-1, S-2, P-1, F-1, F-2); the proof effort routinely
  surfaces more.
- **Stop and flag** if a milestone reveals an attack: a concrete trace
  `τ` that satisfies `WellFormedTrace τ` but for which the intended
  invariant fails.

When in doubt: prefer reporting the obstacle to inventing an axiom to
plow through it. The trust footprint of `bridge_solvency` is small
precisely because Milestones A–H either grounded each axiom in a
genuine cryptographic / committee assumption or stopped and asked.

---

## Status

### What is closed

`formal/Oxide/Oxide.lean` proves three load-bearing theorems:

1. **`bridge_solvency`** (line 4978) — the §8 numerical-corollary form:

   ```text
   ∀ τ, WellFormedTrace τ →
        τ.initial.portal.locked = 0 →
        actualReleased τ ≤ depositedSum τ
   ```

   "The bridge cannot pay out more than has been deposited in
   aggregate." Trust footprint: `propext + Quot.sound` only (Lean
   core).

2. **`releases_pairwise_disjoint_inputs`** (line 6167) — the
   pairwise-disjointness side of §8's injection form:

   ```text
   ∀ τ, WellFormedTrace τ →
        τ.initial.portal.freeze = none →
        ∀ i j ν, i ≠ j ∧ ν shared between input sets at i and j → False
   ```

   Closes the structural side: distinct release events use distinct
   input nullifiers. Trust footprint: Milestone-B/F/G axioms (listed
   below).

3. **`authentication`** (near end of file) — the §8 *injection
   form* assembled into a single theorem:

   ```text
   ∀ τ, WellFormedTrace τ → LegitTrace τ →
        τ.initial.portal.freeze = none →
          (∀ release at position i, ∃ LegitExit chain at preStateAt i
             matching recipient and amount)
        ∧ (∀ distinct positions i j, disjoint input nullifier sets)
   ```

   - Conjunct (2) — pairwise disjointness — closed by
     `releases_pairwise_disjoint_inputs`.
   - Conjunct (1), `T_recover_notes` branch — closed by
     `recover_notes_legitimacy` (no splice needed).
   - Conjunct (1), `T_l1withdraw` / `T_recover_msg` branches —
     closed by `cosig_release_legitimacy` (Milestone I, below).

   `theorem authentication` is sorry-free. Trust footprint listed
   below.

### Why the authentication theorem matters

This is the single statement that captures "every release goes to the
**rightful owner of a legit note chain**" — i.e. whoever currently
controls a note that traces, through any number of honest L2 transfers,
back to an honest L1 deposit. The notion of "rightful owner" is the
conclusion of the `Legit` inductive predicate (FORMAL_SPEC §7,
`Oxide.lean` line 1353):

- **`Legit.claim`** — base case: a note minted directly from an honest
  L1 deposit, bound via stealth-tag to the depositor's secret.
- **`Legit.spend`** — inductive step: a note created by a TEE-attested
  L2 operation whose input notes are themselves `Legit` and whose
  conservation balances. The transfer arm — a recipient's new note is
  `Legit` because the sender's input note was `Legit` and the operation
  conserved value (with optional change note for the sender, also
  `Legit`).

Authentication = injection from releases to disjoint `LegitExit` chains
+ matching (recipient, amount) per release. Numerical conservation
(`bridge_solvency`) plus authentication (this theorem) plus L7's
amount bookkeeping is what upgrades "no money created" to "no money
diverted."

### Trust footprint of `authentication` (current)

`#print axioms authentication` lists, beyond Lean core (`propext`,
`Quot.sound`, `Classical.choice`):

- Cryptographic / committee / verifier axioms (already in the budget
  for any injection-form proof):
  - `committee_nullifier_uniqueness` (C1).
  - `forced_exit_verifier_sound` (Noir verifier soundness contract).
  - `archive_contains_block_implies_list_membership` (Merkle ↔ archive
    bridge).
- Skolemizations from B / F / G:
  - `chained_cosig_burn_tx_witness` (B).
  - `required_nullifier_frozen_at_anchor` (F).
  - `required_nullifiers_in_nullifiers` (G).
  - `frozen_nullifiers_archive_root_unique` (G).
  - `tee_exit_message_hashes_max_one` (G1 fix).
  - `outbox_slot_unique` (G2 fix).
  - `enclave_final_canonical_tx_hash` (G).
  - `tx_effects_monotone_along_ancestor` (G).
- Sub-axioms from I (decomposed bundle):
  - `cosig_op_recovery` (I — structural recovery + emissions + conservation).
  - `enclave_note_valid_implies_legit` (I — TEE input-note discipline).
  - `created_silo_in_tee_notes_implies_legit` (I — output-side TEE
    discipline + silo injectivity).

Note that `bridge_solvency`'s footprint stays `propext + Quot.sound` —
the cryptographic / committee / splice axioms only enter via
authentication.

The three Milestone-I sub-axioms are each independent stop-and-flag
candidates: each is unsound iff a specific structural or TEE-discipline
assumption fails (see "Most important next steps" below).

---

## Closed milestones (condensed)

| Milestone | What it delivered                         | Notes                                                                                  |
| --------- | ----------------------------------------- | -------------------------------------------------------------------------------------- |
| A         | `tx_effects` private-log fields           | `tee_required_nullifiers`, `tee_notes`, `tee_metadata`, `tee_exit_message_hashes`.     |
| B         | Burn-tx witness from chained cosig        | Skolem axiom `chained_cosig_burn_tx_witness`.                                          |
| C         | Operation-context recovery                | Skolem axiom `op_context_from_cosig`. Structural projections only.                     |
| D         | `LegitTrace` + `NoteLegitInvariant`       | No new axioms. Per-block legitimacy is a **trace builder obligation**, not an axiom.   |
| E         | Canonical-exit-hash binding (recipient)   | New `Step.l1withdraw` / `Step.recover_msg` premise. Recipient-binding gap closed.      |
| F         | Frozen-archive nullifier-tree binding     | Skolem `required_nullifier_frozen_at_anchor`. Cross-path msg/notes overlap closed.     |
| G         | Pairwise φ-image distinctness + 3 gap fixes | G1 (MAX_EXITS≤1), G2 (outbox-membership premise), G3 (freeze captures current archive). |
| H         | All 5 step-pair lemmas + trace-level dispatch + `releases_pairwise_disjoint_inputs` | Headline pairwise-distinctness theorem closed.    |
| I         | Operation-context legitimacy splice       | Decomposed: 3 focused sub-axioms (`cosig_op_recovery`, `enclave_note_valid_implies_legit`, `created_silo_in_tee_notes_implies_legit`). The previous bundling axiom is now a constructive theorem. `theorem authentication` sorry-free. |
| §6 mono — `ancestor_chain` | Discharge `ancestor_chain_monotone` axiom | `ancestor_chain` promoted from `opaque` to `def`; companion `_monotone` is now a theorem. One §6 monotonicity axiom dropped. |

Detailed write-ups for each milestone are in the file's `/-! ... -/`
comment blocks at the corresponding sections.

### Adversarial findings discovered along the way (closed)

- **Milestone B** — Cosig-tx ambiguity: the spec did not state
  `tee_required_nullifiers ⊆ tx.nullifiers`. Closed in Milestone G via
  `required_nullifiers_in_nullifiers`.
- **Milestone D** — Spend-arm legitimacy gap: `WellFormedTrace ⇒
  LegitTrace` is **not** axiomatized. The injection theorem consumes
  `LegitTrace τ` as a hypothesis so any per-block hole (notably P-1's
  `add_approved_signer_unchecked` test escape) is exposed at the
  `LegitTrace.snoc` premise rather than absorbed by an axiom.
- **Milestone E** — Recipient-binding gap: closed by enforcing
  `exit.message_hash = canonical_exit_hash exit.recipient exit.amount`
  as a constructor premise on the L1-side release steps.
- **Milestone G** — Three spec gaps surfaced and closed:
  - **G1** Multi-exit burn txs (MAX_EXITS > 1) admitted same-burn-tx
    pairs sharing `tee_required_nullifiers`. Closed by axiom
    `tee_exit_message_hashes_max_one`.
  - **G2** Same burn tx at different `archive_root`s. The chained
    Schnorr preimage doesn't carry `archive_root`, so distinct cosigs
    at different archives can match. Closed by adding an
    `OutboxMembership` premise + `outbox_slot_unique`.
  - **G3** `Step.freeze` accepted arbitrary snaps. Closed by
    requiring `archive_contains_block β snap.archive_root` for every
    block already in `s.l2.archive`.

---

## Open work

### Milestone I — Operation-context legitimacy splice (closed, decomposed)

Closed in two stages:

**Stage 1**: a single Skolem axiom `cosig_release_legit_exit_splice`
plus the `LegitTrace.preStateAt_invariant` helper plus the trace-level
`cosig_release_legitimacy` theorem. The two `sorry` branches in
`theorem authentication` are dispatched to `cosig_release_legitimacy`;
`theorem authentication` is sorry-free.

**Stage 2**: the bundling axiom is **decomposed** into three focused
sub-axioms (each a separate stop-and-flag candidate):

1. **`cosig_op_recovery`** — Structural recovery from `EnclaveFinalValid
   s ctx` plus the canonical-hash binding to a complete `(op, σ, txh)`
   witness with `EnclaveExitValid`, L2 emissions, conservation, and
   the `tee_notes` projection. Bundles the structural side of
   Milestones B / C / E.
2. **`enclave_note_valid_implies_legit`** — TEE-attestation
   discipline for input notes: `EnclaveNoteValid s n tx` ⇒ `Legit s n`.
   Captures the §0 TEE-discipline assumption at the per-input level.
3. **`created_silo_in_tee_notes_implies_legit`** — Output-side
   TEE-discipline + silo injectivity on the `Legit` image: a silo'd
   hash in any `tx_effects.tee_notes` log corresponds to a `Legit`
   note when `NoteLegitInvariant` holds.

The previous bundling axiom is now the theorem
`cosig_release_legit_exit_splice` constructively built from the three
sub-axioms + `LegitExit.exit` + Step-extraction helpers. Trust
footprint: `propext + Quot.sound + cosig_op_recovery +
enclave_note_valid_implies_legit + created_silo_in_tee_notes_implies_legit`.

Each sub-axiom can be discharged independently (see "Most important
next steps" below); the structural-flaw probe surface is now visible
at sub-axiom granularity in `#print axioms`.

#### Adversarial-stance posture (load-bearing)

The Milestone-I axiom is the most natural place for a structural-flaw
probe to fail. Specifically, the axiom is *unsound* if any of the
following holds:

- **The TEE could be tricked into signing a NOTE-domain attestation
  for a non-`Legit` note** (P-1's `add_approved_signer_unchecked`
  test escape, or any other implementation hole that bypasses the
  per-note validation). Sub-obligation (2) breaks.
- **Two distinct `Legit` notes share a silo** — a Poseidon2 collision
  under TEE-attested preimage discipline. Sub-obligation (3) breaks.
- **An honest tx's effects could be omitted from `tx_effects`** while
  still being committee-anchored — a committee-correctness violation.
  Sub-obligation (1) breaks.
- **Created notes' silos appear in `tee_notes` without TEE per-note
  attestation** — a TEE-discipline violation on the output side.
  Sub-obligation (4) breaks.

These are exactly the structural-flaw probes the next milestones
should run against the splice axiom. See section below.

---

## Most important next steps that could uncover structural flaws

Ordered by likelihood of surfacing a real flaw, not by effort.

### 1. Structurally discharge the three Milestone-I sub-axioms

The Milestone-I sub-axioms are the load-bearing trust assumptions
that the authentication theorem currently rests on. Replacing each
with a structural derivation from the §0 trust footprint forces the
spec to expose, in detail, the assertion that **every note ever
consumed by an honest cosig was itself created by an honest operation
traceable back to a deposit**.

Each sub-axiom is independently dischargeable:

- **`cosig_op_recovery`** — bundles Milestones B / C structural
  recovery. Structural discharge: replace `chained_cosig_burn_tx_witness`
  (B) and `op_context_from_cosig` (C) with derivations from
  `committee_*` rules + an archive tx-list lookup; recover
  `EnclaveExitValid` from the inner Schnorr cosig + signer registry
  monotonicity. Effort: 3–5 days.
- **`enclave_note_valid_implies_legit`** — TEE-attestation
  discipline. Structural discharge: promote `tee_signed_data_for_note`
  to a structural projection of an `AssertedNote`'s preimage; use
  `grumpkin_schnorr_unforgeable` + canonical-preimage unfolding to
  derive `Legit s n` via induction on the note's attestation chain
  (mapping the per-note Schnorr to either `Legit.claim` or
  `Legit.spend`). Effort: 3–5 days.
- **`created_silo_in_tee_notes_implies_legit`** — output-side
  discipline + silo injectivity on `Legit` image. Structural
  discharge: expand `silo` from `opaque` to `poseidon2(...)` of the
  note's preimage; derive injectivity (modulo signature) from
  `poseidon2_collision_free`; combine with `NoteLegitInvariant`'s
  existential. Effort: 2–3 days.

Each sub-axiom is the right shape for an adversarial discharge: if
it *can* be derived, that axiom drops out; if it *can't*, the
obstruction is a structural finding and a candidate attack vector.
Total effort for full structural expansion: 8–13 days.

If any sub-axiom resists discharge without inventing a new axiom
that amounts to re-asserting authentication, that is itself the
adversarial result: the spec's TEE-discipline assumption is
load-bearing in a way that cannot be reduced to lower-level
cryptographic / committee assumptions, and the design's authentication
property *is* a non-trivial trust assumption rather than a derivable
consequence.

### 2. Discharge `LegitTrace`'s `T_l2_block` snoc premise from
   `WellFormedTrace` + impl invariants

The injection theorem currently consumes `LegitTrace τ` as a hypothesis
(deliberate — see the Milestone D adversarial finding). Discharging it
*from* `WellFormedTrace τ` plus impl-side validation invariants
(`validation.nr::validate_required_nullifiers`,
`addr_preimage_ok`, `nsk_ok`, the in-circuit signer registration check)
would close the loop: it would either produce a clean
`well_formed_implies_legit_trace` theorem (no new axioms) or surface
the implementation hole that prevents it.

The path:

- Expand the §6 atoms `addr_preimage_ok` and `nsk_ok` from `opaque ...
  → Prop` to actual definitions over the §4 Crypto-objects layer.
- Trace through `T_l2_block`'s committee correctness rules (C1–C5):
  for each tx kind, show that the cosig premises plus the trusted-L2
  constraints force the post-block notes to be `Legit`.
- Surface what implementation invariants are required and check them
  against `noir-projects/aztec-nr/oxide_tee_contract/`.

This step is where P-1 (`add_approved_signer_unchecked`) becomes a
formal obstruction: any expansion of the snoc discharge will require a
premise that the impl currently does not enforce, surfacing the test
escape as a soundness concern rather than a stylistic divergence.

### 3. Expand the remaining two §6 monotonicity axioms

`enclave_pk_registered_monotone` and `ancestor_effects_proof_monotone`
are still axioms. (`ancestor_chain_monotone` was discharged: see
"Closed milestones" — `ancestor_chain` is now a `def` over
co-membership in some proven archive root, and monotonicity is a
theorem from `StateAncestor`'s `proven_archive` subset conjunct plus
the `l2`-independence of Merkle membership.) The remaining two ought
to be provable once the corresponding §6 atoms (`enclave_pk_registered_at`,
`ancestor_effects_proof_ok`) are expanded against the §4 Crypto-objects
layer + `merkle_monotone`. If either resists expansion (a non-monotone
witness exists), that is a model bug — `Legit.monotone` and
`LegitExit.monotone` rely on them, so any counterexample falsifies
the chain semantics.

These two are more invasive than `ancestor_chain` because:
- `enclave_pk_registered_at` reads a public-data slot of a specific
  block; making it `def` requires extending `L2Trusted` with an
  `approved_signers` slice (or projecting from existing structure).
- `ancestor_effects_proof_ok` is a Merkle predicate over `(tx, anc, l2)`;
  making it `def` requires the same `L2Trusted` extension plus a
  block→public-data-root projection.

### 4. Construct an explicit `WellFormedTrace` that
   `theorem authentication` cannot accept

A targeted negative test: build a `Trace τ` against the spec where the
intended-as-honest steps satisfy `WellFormedTrace τ` but where a
specific implementation-side weakening (P-1, S-1, S-2, F-1, F-2) lets
the trace mint a non-`Legit` note. If `theorem authentication` accepts
this trace, the spec is too weak (a stop-and-flag); if it rejects it
exactly at the offending block, the spec correctly exposes the impl
gap.

This is laborious (concrete trace construction in Lean) but is the
strongest evidence that the proof effort is doing real work and not
being narrowly tuned to a friendly trace.

### 5. Replace the `chained_cosig_burn_tx_witness` Skolem axiom with a
   structural recovery from `BlockHash`'s tx-list lookup

`chained_cosig_burn_tx_witness` is the load-bearing existential for B.
Replacing it with a structural lookup (extending `archive` /
`BlockHash` to expose a tx-list field, plus deriving the existential
from committee correctness + (A4)) drops one axiom from the trust
budget and forces an explicit treatment of the
`block → list of (txh, TxEffects)` correspondence. The most likely
finding: a non-trivial assumption about uniqueness of cosigs per burn
tx surfaces here.

### 6. Build the actual Noir circuit for `FORCED_EXIT_VERIFIER`

`forced_exit_verifier_sound` is the strongest spec-level axiom in the
recover_notes path. The Noir circuit doesn't yet exist in-tree (only
the IVerifier interface + `MockForcedExitVerifier.sol`). Implementing
the circuit and showing it discharges the four clauses of
`forced_exit_verifier_sound` is engineering work, but the *act of
trying* would surface any gap between the axiom's stated contract and
what a real Plonky2/Honk proof can deliver — particularly around clause
(iv) (frozen-archive non-inclusion).

---

## Related future work (not on the critical path)

### §6 atom expansion (closes the remaining two monotonicity axioms)

Two §6 monotonicity axioms are still load-bearing for
`Legit.monotone` / `LegitExit.monotone`:

- `enclave_pk_registered_monotone`
- `ancestor_effects_proof_monotone`

(The third, `ancestor_chain_monotone`, has been discharged structurally
— `ancestor_chain` is now a `def` over co-membership in some proven
archive root, and monotonicity follows from `StateAncestor`.)

Expanding the remaining two §6 atoms (`enclave_pk_registered_at`,
`ancestor_effects_proof_ok`) against the §4 Crypto-objects layer
discharges each axiom once the model exposes the public-data subtree
projection and the archive-tree structures.

Independent of Milestone I — authentication will still depend on these
axioms (or their expanded proofs) via `Legit.monotone`.

**Effort**: 2–4 days each, possibly surfaces implementation asymmetries.

### Implementation catch-up (FORMAL_SPEC §12)

The proof's threat model assumes the spec-correct enforcement of
several checks the implementation currently skips:

- **S-1**: signer-registry read at operation anchor (Merkle proof
  against `BlockHeader.publicDataTree.root`), not PXE head.
  Highest-leverage fix; one-line spec change in `signer.ts:508`/`732`
  + `validation.nr:166-172`.
- **S-2**: forced-exit non-inclusion at frozen archive root, not
  operation anchor. One-line patch in `signForcedExitFinalization`
  (`signer.ts:801-805`).
- **P-1**: remove `add_approved_signer_unchecked` test escape
  (`main.nr:58-61`).
- **F-1, F-2**: see FORMAL_SPEC §12 — outbox-bookkeeping divergences.

These are implementation bugs the spec exposes. Closing them doesn't
change anything in `formal/Oxide/Oxide.lean`, but is needed for the
implementation to inherit the proof's guarantees.

### Trust-footprint hygiene

After Milestone I lands, run `#print axioms authentication` and audit
the result against the budget listed in "Trust footprint of
`authentication`" above. Any axiom not on that list is either a new
finding or a regression in someone else's proof.

---

## Adversarial outcomes the remaining work could surface

Restated from the original TODO and updated for the current state:

- **Spend-arm legitimacy gap (P-1 leak)** — most likely to surface in
  step 1 (structural discharge of `cosig_release_legit_exit_splice`,
  sub-obligation (2)) or in step 2 (`LegitTrace ⇒ WellFormedTrace`
  derivation). Concrete shape: a block whose `tee_notes` log carries
  a hash with no `Legit` chain backing.
- **`silo` collision on `Legit`-producible notes** — would surface in
  step 1 (sub-obligation (3)). Concrete shape: two distinct notes
  with the same `silo` whose `Legit` chains diverge.
- **Cosig-tx non-uniqueness in structural form** — would surface in
  step 5 (replacing the B Skolem axiom). Concrete shape: a block with
  two distinct burn txs whose chained cosigs are observationally
  identical.
- **Forced-exit verifier contract gap** — would surface in step 6
  (building the Noir circuit). Concrete shape: a public-input set the
  axiom accepts but no Plonky2/Honk proof can deliver.
- **`Step.freeze` archive-monotonicity bypass** — already closed by
  G3, but if the implementation's freeze flow violates the
  `archive_contains_block β snap.archive_root` premise, the recover-*
  paths can be replayed against a stale snapshot. Watch this one
  during impl catch-up.

If the design is sound, the structural discharge of step 1 composes
and the trust footprint of `theorem authentication` shrinks to the
§0 cryptographic / committee axioms. If it isn't, the proof fails at
one of the four sub-obligations of the splice axiom — and we have a
concrete attack vector to report upstream.
