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
  that breaks an assumed invariant.
- **Stop and flag** if a milestone reveals an attack: a concrete trace
  `τ` that satisfies `WellFormedTrace τ` but for which the intended
  invariant fails.

When in doubt: prefer reporting the obstacle to inventing an axiom to
plow through it. The trust footprint of `bridge_solvency` is small
precisely because the closed milestones either grounded each axiom in a
genuine cryptographic / committee assumption or stopped and asked.

This TODO has **two distinct lists of work**:

- **[Part A — Spec / Lean robustness](#part-a--spec--lean-robustness)**:
  shrinking the trust footprint of the Lean theorems, decomposing
  bundled axioms, structurally discharging axioms where possible. Work
  here lives in `formal/Oxide/Oxide.lean` and the spec layer.
- **[Part B — Implementation gaps](#part-b--implementation-gaps)**:
  properties the implementation
  *should* enforce but does not. Work here lives in
  `yarn-project/` / `noir-projects/` / `l1-contracts/`. Closing
  Part B does not change anything in the Lean, but is required for
  the spec's guarantees to apply to the actual deployment.

The two are interlocking: each Part-B gap surfaces as either an
unsatisfiable hypothesis (`LegitTrace τ` not constructible for
production traces) or as an axiom whose semantics the impl does not
back up. Either way, the spec's headline theorem is *vacuous* on the
production deployment until the gap is closed.

---

## Status

### What is closed in the Lean

`formal/Oxide/Oxide.lean` proves three load-bearing theorems:

1. **`bridge_solvency`** — the §8 numerical-corollary form:

   ```text
   ∀ τ, WellFormedTrace τ →
        τ.initial.portal.locked = 0 →
        actualReleased τ ≤ depositedSum τ
   ```

   "The bridge cannot pay out more than has been deposited in
   aggregate." Trust footprint: `propext + Quot.sound` only (Lean
   core).

2. **`releases_pairwise_disjoint_inputs`** — the
   pairwise-disjointness side of §8's injection form:

   ```text
   ∀ τ, WellFormedTrace τ →
        τ.initial.portal.freeze = none →
        ∀ i j ν, i ≠ j ∧ ν shared between input sets at i and j → False
   ```

   Distinct release events use distinct input nullifiers. Trust
   footprint: Milestone-B/F/G axioms.

3. **`authentication`** — the §8 *injection form*:

   ```text
   ∀ τ, WellFormedTrace τ → LegitTrace τ →
        τ.initial.portal.freeze = none →
          (∀ release at position i, ∃ LegitExit chain at preStateAt i
             matching recipient and amount)
        ∧ (∀ distinct positions i j, disjoint input nullifier sets)
   ```

   `theorem authentication` is sorry-free.

### Why the authentication theorem matters

The single statement that captures "every release goes to the
**rightful owner of a legit note chain**" — i.e. whoever currently
controls a note that traces, through any number of honest L2 transfers,
back to an honest L1 deposit. The notion of "rightful owner" is the
conclusion of the `Legit` inductive predicate (`Oxide.lean` line 1353):

- **`Legit.claim`** — base case: a note minted directly from an honest
  L1 deposit, bound via stealth-tag to the depositor's secret.
- **`Legit.spend`** — inductive step: a note created by a TEE-attested
  L2 operation whose input notes are themselves `Legit` and whose
  conservation balances.

Authentication = injection from releases to disjoint `LegitExit`
chains + matching (recipient, amount) per release. Numerical
conservation (`bridge_solvency`) plus authentication plus L7's amount
bookkeeping is what would upgrade "no money created" to "no money
diverted" *if* the impl-side gaps in Part B are closed.

### Trust footprint of `authentication` (current)

`#print axioms authentication` lists, beyond Lean core (`propext`,
`Quot.sound`, `Classical.choice`):

- Cryptographic / committee / verifier axioms:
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
  - `cosig_op_recovery` (structural recovery + emissions + conservation).
  - `enclave_note_valid_implies_legit` (TEE input-note discipline).
  - `created_silo_in_tee_notes_implies_legit` (output-side TEE
    discipline + silo injectivity).

`bridge_solvency`'s footprint stays `propext + Quot.sound` — the
cryptographic / committee / splice axioms only enter via authentication.

### Closed milestones (condensed)

| Milestone                  | What it delivered                                                                   | Notes                                                                                                                                                                            |
| -------------------------- | ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A                          | `tx_effects` private-log fields                                                     | `tee_required_nullifiers`, `tee_notes`, `tee_metadata`, `tee_exit_message_hashes`.                                                                                               |
| B                          | Burn-tx witness from chained cosig                                                  | Skolem axiom `chained_cosig_burn_tx_witness`. (See Part B — depends on circuit-level extraction the impl doesn't perform.)                                                       |
| C                          | Operation-context recovery                                                          | Skolem axiom `op_context_from_cosig`. Structural projections only.                                                                                                               |
| D                          | `LegitTrace` + `NoteLegitInvariant`                                                 | No new axioms. Per-block legitimacy is a **trace builder obligation**, not an axiom. (See Part B — `LegitTrace` is unconstructible without the impl-side `tee_notes` extractor.) |
| E                          | Canonical-exit-hash binding (recipient)                                             | New `Step.l1withdraw` / `Step.recover_msg` premise. Recipient-binding gap closed.                                                                                                |
| F                          | Frozen-archive nullifier-tree binding                                               | Skolem `required_nullifier_frozen_at_anchor`. Cross-path msg/notes overlap closed.                                                                                               |
| G                          | Pairwise φ-image distinctness + 3 gap fixes                                         | G1 (MAX_EXITS≤1), G2 (outbox-membership premise), G3 (freeze captures current archive).                                                                                          |
| H                          | All 5 step-pair lemmas + trace-level dispatch + `releases_pairwise_disjoint_inputs` | Headline pairwise-distinctness theorem closed.                                                                                                                                   |
| I                          | Operation-context legitimacy splice                                                 | Decomposed: 3 focused sub-axioms. The previous bundling axiom is now a constructive theorem. `theorem authentication` sorry-free.                                                |
| §6 mono — `ancestor_chain` | Discharge `ancestor_chain_monotone` axiom                                           | `ancestor_chain` promoted from `opaque` to `def`; companion `_monotone` is now a theorem. One §6 monotonicity axiom dropped.                                                     |

Detailed write-ups for each milestone are in the file's `/-! ... -/`
comment blocks at the corresponding sections.

### Adversarial findings discovered along the way (closed)

- **Milestone B** — Cosig-tx ambiguity: the spec did not state
  `tee_required_nullifiers ⊆ tx.nullifiers`. Closed in Milestone G via
  `required_nullifiers_in_nullifiers`.
- **Milestone D** — Spend-arm legitimacy gap: `WellFormedTrace ⇒
  LegitTrace` is **not** axiomatized. The injection theorem consumes
  `LegitTrace τ` as a hypothesis so any per-block hole is exposed at
  the `LegitTrace.snoc` premise rather than absorbed by an axiom.
- **Milestone E** — Recipient-binding gap: closed by enforcing
  `exit.message_hash = canonical_exit_hash exit.recipient exit.amount`
  as a constructor premise on the L1-side release steps.
- **Milestone G** — Three spec gaps surfaced and closed (G1 / G2 / G3,
  see milestone table).

### Open adversarial findings (unclosed)

These are in **Part B** below — they are findings about the
implementation, not the spec, and they are why `theorem authentication`
is currently vacuous on the production deployment:

- **B-1** (`tee_notes` is not extraction-validated). Top-priority.
- **B-2** through **B-6** (impl divergences: P-1, S-1, S-2,
  F-1, F-2).

---

# Part A — Spec / Lean robustness

Work that lives in `formal/Oxide/Oxide.lean`. Each item shrinks the
trust footprint of `theorem authentication` or surfaces a structural
flaw probe that the bundled axioms would otherwise hide.

Ordered by likelihood of surfacing a real flaw, not by effort.

## A-1. Structurally discharge the three Milestone-I sub-axioms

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
  derive `Legit s n` via induction on the note's attestation chain.
  Effort: 3–5 days.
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
adversarial result.

## A-2. Discharge `LegitTrace`'s `T_l2_block` snoc premise from `WellFormedTrace` + impl invariants

The injection theorem currently consumes `LegitTrace τ` as a hypothesis
(deliberate — see the Milestone D adversarial finding). Discharging it
*from* `WellFormedTrace τ` plus impl-side validation invariants would
close the loop: it would either produce a clean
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

This is also where **B-1** (the `tee_notes` extractor gap) becomes a
hard formal obstruction: any expansion of the snoc discharge requires
that `tee_notes` entries be Schnorr-validated at extraction time,
which the impl does not currently do.

## A-3. Expand the remaining two §6 monotonicity axioms

`enclave_pk_registered_monotone` and `ancestor_effects_proof_monotone`
are still axioms. (`ancestor_chain_monotone` was discharged: see
"Closed milestones" — `ancestor_chain` is now a `def` over
co-membership in some proven archive root, and monotonicity is a
theorem.) The remaining two ought to be provable once the
corresponding §6 atoms (`enclave_pk_registered_at`,
`ancestor_effects_proof_ok`) are expanded against the §4 Crypto-objects
layer + `merkle_monotone`.

These two are more invasive than `ancestor_chain` because:
- `enclave_pk_registered_at` reads a public-data slot of a specific
  block; making it `def` requires extending `L2Trusted` with an
  `approved_signers` slice.
- `ancestor_effects_proof_ok` is a Merkle predicate over `(tx, anc, l2)`;
  making it `def` requires the same `L2Trusted` extension plus a
  block→public-data-root projection.

If either resists expansion (a non-monotone witness exists), that is
a model bug. **Effort**: 2–4 days each.

## A-4. Construct an explicit `WellFormedTrace` that `theorem authentication` cannot accept

A targeted negative test: build a `Trace τ` against the spec where the
intended-as-honest steps satisfy `WellFormedTrace τ` but where a
specific implementation-side weakening (B-1, P-1, S-1, S-2, F-1, F-2)
lets the trace mint a non-`Legit` note. If `theorem authentication`
accepts this trace, the spec is too weak (a stop-and-flag); if it
rejects it exactly at the offending block, the spec correctly exposes
the impl gap.

This is laborious (concrete trace construction in Lean) but is the
strongest evidence that the proof effort is doing real work and not
being narrowly tuned to a friendly trace.

## A-5. Replace the `chained_cosig_burn_tx_witness` Skolem axiom with a structural recovery

`chained_cosig_burn_tx_witness` is the load-bearing existential for B.
Replacing it with a structural lookup (extending `archive` /
`BlockHash` to expose a tx-list field, plus deriving the existential
from committee correctness + (A4)) drops one axiom from the trust
budget and forces an explicit treatment of the
`block → list of (txh, TxEffects)` correspondence. The most likely
finding: a non-trivial assumption about uniqueness of cosigs per burn
tx surfaces here. **Effort**: 3–5 days.

## A-6. Trust-footprint hygiene

After each major change, run `#print axioms authentication` and audit
the result against the budget listed in "Trust footprint of
`authentication`" above. Any axiom not on that list is either a new
finding or a regression in someone else's proof.

## Adversarial outcomes Part-A work could surface

- **`silo` collision on `Legit`-producible notes** — would surface in
  A-1 (sub-obligation `created_silo_in_tee_notes_implies_legit`).
  Concrete shape: two distinct notes with the same `silo` whose
  `Legit` chains diverge.
- **Cosig-tx non-uniqueness in structural form** — would surface in
  A-5. Concrete shape: a block with two distinct burn txs whose
  chained cosigs are observationally identical.
- **Non-monotone signer registry or effects-proof** — would surface
  in A-3. Concrete shape: a `(s', s)` pair with `s' ⊑ s` and a `(pk,
  anc)` registered at `s'.l2` but not at `s.l2`.

If the design is sound, A-1 composes and the trust footprint of
`theorem authentication` shrinks to the §0 cryptographic / committee
axioms plus whatever the impl-side axioms (Part B) require. If it
isn't, the proof fails at one of the four sub-obligations of the
splice axiom — and we have a concrete attack vector.

---

# Part B — Implementation gaps

Every premise of every spec-level
structural definition (`Legit.claim`, `Legit.spend`, `LegitExit.exit`,
`LegitExit.forced`, `EnclaveSpendValid`, `EnclaveExitValid`,
`EnclaveNoteValid`, `EnclaveClaimValid`, `EnclaveForcedExitValid`, the
per-`Step` premises) corresponds to an impl-side enforcement
requirement. If the implementation does not enforce a premise, the
spec's claims that depend on that premise do not apply to the actual
deployment — regardless of whether any specific Lean axiom names that
premise.

The TEE in particular is supposed to be performing the checks
detailed in each `Enclave*Valid` and `Legit.*` constructor at the
moment it issues a Schnorr attestation. If the TEE skips a check
(e.g. doesn't verify each input note's NOTE-domain Schnorr at spend
time, doesn't verify the Merkle proof of an L1L2Msg at claim time,
doesn't enforce conservation), then the TEE-discipline assumption
that `enclave_note_valid_implies_legit` rests on is unsupported by
the actual TEE code, and `theorem authentication` is vacuous on
production traces.

## Scope of Part B

Two kinds of items live here:

- **B-Audit**: a systematic enumeration of impl-side enforcement
  requirements per spec-level structural definition. Each premise
  needs a mapping to a specific impl-side check + status. This is
  the comprehensive list — if a premise has no enforcement mapping,
  it is an implicit trust assumption, which is itself a gap.
- **B-1 through B-7**: specific known gaps surfaced during proof
  work. These are *instances* of B-Audit findings — the ones we have
  high confidence about. Many more entries likely belong here once
  B-Audit is completed.

Closing Part B is a software-engineering task in
`yarn-project/` / `noir-projects/` / `l1-contracts/`, not a Lean-side
proof change. Ordered below by severity / load-bearingness on
`theorem authentication`.

### Valid impl-side enforcement layers

For each premise, valid enforcement layers are:

- **Rollup-committed public data**: state changes / nullifier
  emissions / L1L2Msg deliveries / archive roots that the rollup's
  state-transition function commits. Trustworthy under committee
  correctness (C1–C5).
- **L1 contract logic**: `TEEPortal.sol` / outbox checks / ECDSA
  verification on L1. Trustworthy under EVM execution semantics.
- **Trusted-side extractor**: code that runs *outside* private
  circuits (in the TEE enclave's run-time, in `signer.ts` invoked by
  the TEE, or in an L1 verifier) and re-validates data before
  letting it propagate. Trustworthy if implemented correctly.

Invalid enforcement layers (these do **not** count):

- **"Inside the private circuit"**: the threat model rejects this.
  The whole point of layering TEE attestation on top of Aztec is
  that private circuits can have soundness bugs. Any check that
  lives only as a circuit constraint is not trusted.
- **PXE-side helper**: a helper for note discovery / wallet UX. The
  attacker doesn't go through the PXE.
- **Implicit "the impl probably does this"**: every check needs an
  identifiable site in the trusted layer.

## B-Audit. Systematic enforcement audit

For each spec-level structural definition, list its premises and
identify the impl-side enforcement layer. Status:

- ✅ verified at the right layer
- ❌ known gap (cross-references B-1 through B-7)
- ❓ enforcement layer unknown / needs verification by reading impl

This audit is **intentionally conservative**: anything I haven't
directly verified is marked ❓. The goal is to surface assumptions, not
to claim coverage we don't have.

### B-Audit.A. `Legit.claim` premises (deposit-derived notes)

Spec (`Oxide.lean` line 1353):

```
| claim s n m secret
        h_msg : s.l2.l1_to_l2_msgs m = true
        h_amt : m.amount = n.amount
        h_null : s.l2.nullifiers (nullifier_for_l1_msg m s.portal.l2_bridge) = true
        h_stealth : ∃ portal chainId, m.recipient_hash =
                       stealth_recipient_hash secret n.owner portal chainId
        h_claim : ∃ ci : ClaimInputs, EnclaveClaimValid s ci ∧ ...
```

Per-premise enforcement requirement:

| #   | Premise                  | Impl-side enforcement requirement                                                                | Status                                 |
| --- | ------------------------ | ------------------------------------------------------------------------------------------------ | -------------------------------------- |
| 1   | `m ∈ l1_to_l2_msgs`      | TEE verifies Merkle proof of `m` against the L2 inbox tree at the operation's anchor             | ❓ verify in `signer.ts` claim flow     |
| 2   | `m.amount = n.amount`    | TEE checks at claim time                                                                         | ❓ verify in `validation.nr` claim path |
| 3   | claim nullifier consumed | rollup-committed (post-claim state), enforced by L2 STF on inclusion                             | ✅ committee correctness                |
| 4   | stealth-tag binding      | TEE checks `m.recipient_hash` matches `stealth_recipient_hash(secret, n.owner, portal, chainId)` | ❓ verify in TEE claim flow             |
| 5   | `EnclaveClaimValid s ci` | full claim attestation chain (see B-Audit.E)                                                     | depends                                |

Most likely gap: premise 4 (stealth-tag binding). If the TEE doesn't
verify the recipient-hash derivation from the stated secret, an
attacker could claim a deposit to a different L2 address than the
depositor intended. Needs impl verification.

### B-Audit.B. `Legit.spend` premises (the user's example)

Spec (`Oxide.lean` line 1380):

```
| spend s s' h_anc n inputs deposits
        h_inputs_nonempty : inputs ≠ []
        h_inputs_legit : ∀ n' ∈ inputs, Legit s' n'
        h_inputs_nulled : ∀ n' ∈ inputs,
                            s.l2.nullifiers (nullifier_of_note n') = true
        h_deposits_l1 : ∀ d ∈ deposits, s.l2.l1_to_l2_msgs d = true
        h_deposits_nulled : ...
        h_sig : ∃ sp : SpendInputs,
                  sp.input_notes = inputs ∧
                  EnclaveSpendValid s sp ∧
                  (∀ n' ∈ inputs, nullifier_of_note n' ∈
                     (tee_signed_data_for_note n).required_nullifiers) ∧
                  (∀ d ∈ deposits, nullifier_for_l1_msg d s.portal.l2_bridge ∈
                     (tee_signed_data_for_note n).required_nullifiers) ∧
                  silo n ∈ (tee_signed_data_for_note n).tee_notes
```

Per-premise enforcement requirement:

| #   | Premise                                                                | Impl-side enforcement requirement                                                                                               | Status                                                      |
| --- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| 1   | `inputs ≠ []`                                                          | TEE rejects spends with no input notes                                                                                          | ❓ verify                                                    |
| 2   | `∀ n' ∈ inputs, Legit s' n'`                                           | **TEE verifies each input's NOTE-domain Schnorr** at extraction; canonical preimage matches `tee_signed_data_for_note n'`       | ❌ B-1 (extractor missing)                                   |
| 3   | input nullifiers consumed                                              | rollup-committed (post-spend)                                                                                                   | ✅ committee correctness                                     |
| 4   | deposit `m ∈ l1_to_l2_msgs`                                            | TEE verifies inbox-tree Merkle proof for each deposit                                                                           | ❓ verify                                                    |
| 5   | deposit nullifiers consumed                                            | rollup-committed (post-spend)                                                                                                   | ✅ committee correctness                                     |
| 6   | `EnclaveSpendValid s sp`                                               | full spend attestation chain (see B-Audit.E)                                                                                    | depends                                                     |
| 7   | input nullifiers ∈ new note's required_nullifiers (canonical preimage) | TEE constructs the new note's preimage to bind input nullifiers; verifies canonical preimage before issuing NOTE-domain Schnorr | ❓ verify TEE constructs preimage correctly                  |
| 8   | deposit nullifiers ∈ new note's required_nullifiers                    | as #7                                                                                                                           | ❓ verify                                                    |
| 9   | `silo n ∈ tee_signed_data_for_note n.tee_notes`                        | TEE binds new note's silo into its NOTE-domain attestation                                                                      | ❓ verify                                                    |
| 10  | conservation (sum inputs + sum deposits = sum created)                 | **TEE verifies conservation at spend time**                                                                                     | ❓ verify (this is implicit in the above but needs checking) |

Most critical:

- **#2** is B-1: the TEE must verify each input's NOTE-domain Schnorr
  at extraction. Without the extractor, the input-legit chain is
  broken.
- **#10 conservation** is the user's specific concern: if the TEE
  doesn't enforce conservation, an attacker could spend $1 of input
  to mint $1000 of output. This is fundamental and must be checked.
  Verify in `signer.ts` spend flow.
- **#7, #8, #9** are about the new note's TEE attestation. The TEE
  signs over a canonical preimage; the impl must construct that
  preimage correctly with the right input/deposit nullifiers and
  silo. If the impl skips, an attacker can construct a "spend" that
  bypasses the recursive Legit chain.

### B-Audit.C. `LegitExit.exit` premises

Spec (`Oxide.lean` line 1421):

```
| exit s s' h_anc e op σ
        h_in_exits : e ∈ op.exits
        h_inputs_nonempty : op.spend.input_notes ≠ []
        h_inputs_legit : ∀ n' ∈ op.spend.input_notes, Legit s' n'
        h_created_legit : ∀ c ∈ op.created, Legit s c
        h_inputs_nulled : ∀ n', s.l2.nullifiers (nullifier_of_note n') = true
        h_deposits_l1 / h_deposits_nulled : ...
        h_conservation : Σ inputs + Σ deposits = e.amount + Σ created
        h_enclave_valid : EnclaveExitValid s op e σ
        h_canonical : e.message_hash = canonical_exit_hash e.recipient e.amount
```

Per-premise enforcement:

| #   | Premise                                                     | Impl-side enforcement                                                                         | Status                                                                                                 |
| --- | ----------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| 1   | `e ∈ op.exits`                                              | TEE produces EXIT cosig only over operations whose `op.exits` includes `e`                    | ❓ verify TEE op-context construction                                                                   |
| 2   | inputs nonempty                                             | as B-Audit.B #1                                                                               | ❓                                                                                                      |
| 3   | input notes Legit                                           | as B-Audit.B #2                                                                               | ❌ B-1                                                                                                  |
| 4   | created notes Legit                                         | recursive — each created note must itself be `Legit s` (NOTE-domain Schnorr at creation time) | ❌ B-1 (output side)                                                                                    |
| 5   | input/deposit nullifiers consumed                           | rollup-committed                                                                              | ✅                                                                                                      |
| 6   | deposit L1L2Msg present                                     | rollup-committed                                                                              | ✅                                                                                                      |
| 7   | conservation                                                | TEE checks at exit time                                                                       | ❓ verify in `signer.ts` exit flow                                                                      |
| 8   | `EnclaveExitValid`                                          | full exit attestation chain (see B-Audit.E)                                                   | depends                                                                                                |
| 9   | `e.message_hash = canonical_exit_hash e.recipient e.amount` | L1 portal recomputes `getWithdrawContentHash` from `(recipient, amount)` and binds            | ✅ Milestone E enforces this on Step.l1withdraw / Step.recover_msg, mirroring `TEEPortal.sol::withdraw` |

### B-Audit.D. `LegitExit.forced` premises

Spec (`Oxide.lean` line 1494):

```
| forced s e fctx
        h_recipient : e.recipient = fctx.recipient
        h_amount : e.amount = fctx.amount
        h_canonical : e.message_hash = canonical_exit_hash e.recipient e.amount
        h_verifier_accepts : ForcedExitVerifierAccepts ...
```

Per-premise enforcement:

| #   | Premise               | Impl-side enforcement                             | Status                        |
| --- | --------------------- | ------------------------------------------------- | ----------------------------- |
| 1   | recipient match       | structural (`fctx.recipient` is the public input) | ✅                             |
| 2   | amount match          | structural                                        | ✅                             |
| 3   | canonical hash        | as B-Audit.C #9                                   | ✅                             |
| 4   | Noir verifier accepts | actual circuit + L1 verifier contract             | ❌ B-7 (circuit doesn't exist) |

Plus: the Noir circuit's clauses (i)–(iv) (`forced_exit_verifier_sound`)
each need to be enforced by the actual circuit when it exists.
Specifically clause (iv) (frozen-archive non-inclusion) — see B-4 (S-2)
for the impl currently checking at the wrong anchor.

### B-Audit.E. `Enclave*Valid` premises (off-chain TEE checks)

The five `Enclave*Valid` predicates (`Note`, `Spend`, `Exit`, `Claim`,
`ForcedExit`) are conjunctions of §6 atoms (`addr_preimage_ok`,
`nsk_ok`, `ancestor_effects_proof_ok`, `siloed_unique_match`,
`has_log_*`, `ancestor_chain`, `enclave_pk_registered_at`, plus
`verify_grumpkin_schnorr`). Each atom should map to a TEE-side check.

Sample mapping (input note attestation, `EnclaveNoteValid`):

| Atom                          | TEE check                                                                           | Status                                   |
| ----------------------------- | ----------------------------------------------------------------------------------- | ---------------------------------------- |
| `verify_grumpkin_schnorr`     | TEE verifies Schnorr against canonical preimage                                     | ❌ B-1 (no extractor at the right layer)  |
| `siloed_unique_match`         | TEE checks the note's silo appears uniquely in the creation tx's `tee_notes`        | ❌ B-1 (depends on `tee_notes` extractor) |
| `has_log_tee_notes`           | TEE checks the silo'd hash is in the creation tx's log                              | ❌ B-1                                    |
| `has_log_required_nullifiers` | TEE checks the creation tx's `tee_required_nullifiers` matches the note's preimage  | ❓ verify                                 |
| `has_log_metadata`            | TEE checks the creation tx's metadata log decodes to the note's signer + anchor     | ❓ verify                                 |
| `ancestor_effects_proof_ok`   | TEE verifies Merkle proof from the creation tx's effects to the note's anchor block | ❓ verify                                 |

For `EnclaveSpendValid` (additional atoms):

| Atom                       | TEE check                                                                                | Status      |
| -------------------------- | ---------------------------------------------------------------------------------------- | ----------- |
| `addr_preimage_ok`         | TEE checks the spender's address matches the canonical addr derivation from the preimage | ❓ verify    |
| `nsk_ok`                   | TEE checks the nullifier secret key derives correctly from the addr preimage             | ❓ verify    |
| `ancestor_chain`           | TEE checks each input note's anchor is an ancestor of `op.spend.anchor`                  | ❓ verify    |
| `enclave_pk_registered_at` | TEE checks the signer is in `approved_signers` at the operation anchor (not PXE head)    | ❌ B-3 (S-1) |

For `EnclaveExitValid` (additional atom):

| Atom                                      | TEE check                                                                | Status                                                 |
| ----------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------ |
| `tee_sign_exit_ok`                        | TEE verifies the EXIT-domain Schnorr against the canonical EXIT preimage | ✅ assumed (`signer.ts` exit flow) — but verify in impl |
| `enclave_pk_registered_at` (at op anchor) | as `EnclaveSpendValid`                                                   | ❌ B-3 (S-1)                                            |

For `EnclaveForcedExitValid`:

| Atom                                                                                            | TEE check       | Status                                                     |
| ----------------------------------------------------------------------------------------------- | --------------- | ---------------------------------------------------------- |
| frozen-archive non-inclusion at `snap.archive_root` (clause iv of `forced_exit_verifier_sound`) | as B-Audit.D #4 | ❌ B-4 (S-2) — impl checks at op anchor, not frozen archive |

### B-Audit.F. `Step.*` premises (rollup-side / L1-side)

Each `Step` constructor's premises map to either rollup-committed
state (mostly ✅) or L1 portal logic (mostly ✅, except where called
out below). Skipping for brevity — most are committee-correctness
consequences. Key items:

- `Step.freeze`: G3 fix requires `archive_contains_block β
  snap.archive_root` for every `β ∈ s.l2.archive`. Impl must enforce
  the freeze captures the current archive head. ❓ verify in
  `TEEPortal.sol::freeze`.
- `Step.l1withdraw` / `Step.recover_msg`: G2 fix requires
  `OutboxMembership ctx.tx_hash exit.message_hash epoch leafIdx`.
  Impl enforces via `outbox.consume(epoch, leafIdx, message)` in
  `TEEPortal.sol::withdraw` / `withdrawPendingMessage`. ✅ assumed
  but verify.
- `Step.recover_notes`: depends on Noir circuit (B-7).

### Audit summary

The following premises are **definitely ❌** (cross-referenced with
the specific B-items below):

- All `Legit.*` and `Enclave*Valid` references to `tee_notes` /
  `verify_grumpkin_schnorr` on extracted log entries → **B-1**.
- `enclave_pk_registered_at` reads → **B-3** (S-1).
- forced-exit non-inclusion anchor → **B-4** (S-2).
- `add_approved_signer_unchecked` test escape → **B-2** (P-1).
- Noir circuit existence → **B-7**.
- F-1, F-2 outbox bookkeeping → **B-5, B-6**.

The following premises are **❓ unverified** and could surface new
gaps when checked against impl:

- `Legit.claim` stealth-tag binding (B-Audit.A #4).
- `Legit.spend` conservation check (B-Audit.B #10) — load-bearing,
  high priority to verify.
- `Legit.spend` new-note preimage construction (B-Audit.B #7, #8,
  #9) — load-bearing.
- All inbox/Merkle-proof checks for L1L2Msg presence in claims
  (B-Audit.A #1, B-Audit.B #4).
- All `Enclave*Valid` atom checks (B-Audit.E ❓ rows).
- `Step.freeze` archive-extension (B-Audit.F).

A **next step** specific to closing the audit: walk every ❓ row in
each table against the actual impl files (`signer.ts`, `validation.nr`,
`TEEPortal.sol`, etc.) and convert each to either ✅ verified or a
new B-N item. Suggested as a separate work item — probably 2–3 days of
impl-reading + write-up.

---

## Specific known gaps (instances of B-Audit findings)

The items below are the specific impl-side gaps surfaced during proof
work that we have high confidence about. They are *not* the complete
list — the B-Audit ❓ rows above represent additional candidates that
need verification.

## B-1. `tee_notes` is not extraction-validated (top priority)

### The finding

The spec's `NoteLegitInvariant` and Milestone B's
`chained_cosig_burn_tx_witness` both treat `(s.l2.tx_effects txh).tee_notes`
as a faithful representation of TEE-attested created notes. The impl
does not actually back this up.

Specifically:

- `tee_notes` is an **unencrypted private log** emission. The rollup
  commits whatever the emitting circuit's constraints allow.
- The asserted-token-contract circuit (`validation.nr` /
  `oxide_tee_contract`) does **not** enforce
  `verify_grumpkin_schnorr` as a circuit constraint on each
  emitted entry. Whatever Schnorr verification exists is at most
  *inside the circuit*, which the threat model explicitly does not
  trust (the entire reason Oxide layers TEE attestation on top of
  Aztec is that private circuits can have soundness bugs).
- `validation.nr::validate_siloed_note_hash_in_tee_notes` is a
  **PXE-side discovery helper**, not a security-bearing extractor.
  It's used by a recipient PXE to confirm a note before adding it
  to its note tree. An attacker has no incentive to call it.
- There is **no trusted-side extractor** that pulls a silo'd hash
  out of `tee_notes`, fetches the corresponding encrypted note +
  signature, runs `verify_grumpkin_schnorr`, and rejects entries
  that fail.

### What this means for the spec

Under the threat model (private circuits not trusted), the chain
"`silo_hash ∈ tx.tee_notes` ⇒ ∃ TEE-attested note with that silo" is
**not justified**. The spec's `NoteLegitInvariant` claims the
existence of a `Legit` witness for every entry, but no extractor in
the impl has actually verified anything about the entries.

Consequence: `LegitTrace τ` is **unconstructible for any production
trace** that admits an adversarial tx with garbage `tee_notes`. The
hypothesis cannot be discharged. `theorem authentication` is
**vacuous** on the actual deployment.

This is also why the spec's `EnclaveNoteValid` is the *correct*
abstraction at the input-note level (it bundles the Schnorr
verification as a conjunct, modeling extraction-time validation), but
`NoteLegitInvariant` and Milestone B's axiom are the *wrong*
abstraction at the log-entry level (they treat the rollup-committed
log as authoritative).

### The fix

Add a **trusted-side extractor** for `tee_notes`. The natural shape:

```
fn extract_tee_notes(txh: TxHash, l2: L2Trusted) -> Vec<(SiloHash, VerifiedWitness)>:
    for entry in l2.tx_effects(txh).tee_notes:
        let (note, signature) = fetch_from_encrypted_log(entry, txh)
        if verify_grumpkin_schnorr(
              note_signer(note),
              poseidon2_serialize(tee_signed_data_for_note(note)),
              signature):
            yield (entry, witness)
        else:
            reject  // do NOT propagate this entry into any downstream invariant
```

Every downstream consumer of `tee_notes` for a security-sensitive
purpose (TEE op-context construction, signer.ts EXIT preimage
assembly, the burn-tx-witness recovery) must go through this
extractor. Today, no such extractor exists.

Where the extraction lives:

- **TEE side**: when constructing an operation context for an EXIT
  cosig, the TEE must verify per-input Schnorrs at extraction. This
  is where `EnclaveNoteValid`'s `verify_grumpkin_schnorr` would land
  — but it has to actually be implemented in the TEE's run-time
  validation, not just modeled in the spec.
- **L1 side**: the burn-tx-witness recovery (Milestone B) implicitly
  requires that `tee_notes` matches the cosig. The L1 portal's
  `withdraw` flow does not currently re-verify this. Either it must,
  or the trust must be relocated entirely to the TEE-side extractor.

### Where it surfaces in the Lean

- `NoteLegitInvariant` (`Oxide.lean`, definition near `Legit`): the
  invariant's truth requires the extractor.
- Milestone B's `chained_cosig_burn_tx_witness`: the axiom asserts
  `tee_notes` matches the cosig's existential.
- Milestone I's `created_silo_in_tee_notes_implies_legit`: takes
  `NoteLegitInvariant` as a premise.
- `LegitTrace.snoc`: trace builder must discharge `NoteLegitInvariant`
  per-block, which is impossible without the extractor.

### Effort

Substantial: requires a real extractor in the TEE / signer code, plus
end-to-end testing that confirms forged `tee_notes` entries are
rejected. Probably 1–2 weeks of impl work plus design review.

### Adversarial-stance posture

This is the **single largest gap** between the spec and the impl.
Closing it is what makes the headline theorem non-vacuous on the
production deployment. Until it's closed, every other Part-B gap is
secondary — even fixing all of P-1 / S-1 / S-2 / F-1 / F-2 leaves
this hole open.

## B-2. P-1 — `add_approved_signer_unchecked` test escape

`main.nr:58-61` of `oxide_tee_contract` allows registering signers
without TEE attestation. If it leaks into prod, the TEE's NOTE-domain
Schnorr at note creation can be issued without the recursive
Legit-chain validation.

A trace containing such a step would have notes that are
TEE-Schnorr-attested but not `Legit`-backed — and `LegitTrace.snoc`'s
`NoteLegitInvariant s_next` premise becomes unprovable at exactly that
step. Even if B-1 is closed, P-1 still breaks the `EnclaveNoteValid →
Legit` chain that sub-axiom B (`enclave_note_valid_implies_legit`)
captures.

**Fix**: remove `add_approved_signer_unchecked` from `main.nr`.
One-line patch.

## B-3. S-1 — Signer registry read at PXE head, not operation anchor

Per the spec (see `Oxide.lean` `enclave_pk_registered_at`'s docstring):
the signer registry must be Merkle-read at the operation's anchor
block's `publicDataTree.root`, not at the PXE head. Today the impl
reads at the PXE head:

- `signer.ts:508` and `signer.ts:732` carry
  `TODO: validate that the signer is registered on L1` (skip the
  check entirely).
- `validation.nr::validate_signer_registration` reads via
  `UtilityContext::new()` rather than via a Merkle proof at
  `operation.anchor_block_hash`.

PXE head is forward of the operation anchor, so retroactive
registrations pass the impl check but fail the spec-correct check.

**Fix**: spec change in `signer.ts:508`/`732` + `validation.nr:166-172`.
Highest-leverage of the impl-side fixes.

## B-4. S-2 — Forced-exit non-inclusion at operation anchor, not frozen archive

Per the spec: forced-exit non-inclusion must be checked at the
**frozen archive root**, not at the operation anchor. Today
`signForcedExitFinalization` (`signer.ts:801-805`) checks at the
operation anchor.

**Fix**: one-line patch in `signForcedExitFinalization`.

## B-5, B-6. F-1, F-2 — Outbox-bookkeeping divergences

Both relate to the L1 outbox's `consumed_outbox` / `outbox.consume`
flow not matching the spec's freeze-monotonicity assumptions (G3
closure). Specific statements live inline in `Oxide.lean`'s `Step.freeze`
docstring + the G3 fix comments.

**Fix**: see the inline G3 fix comments in `Oxide.lean` for the
per-divergence patches.

## B-7. The Noir circuit for `FORCED_EXIT_VERIFIER` doesn't exist

`forced_exit_verifier_sound` is the strongest spec-level axiom in the
recover_notes path. The Noir circuit doesn't yet exist in-tree (only
the IVerifier interface + `MockForcedExitVerifier.sol`). Implementing
the circuit and showing it discharges the four clauses of
`forced_exit_verifier_sound` is engineering work, but the *act of
trying* would surface any gap between the axiom's stated contract and
what a real Plonky2/Honk proof can deliver — particularly around clause
(iv) (frozen-archive non-inclusion).

**Fix**: build the circuit. Substantial Noir work.

## Cross-cutting note: completing the B-Audit

Every Part-B item ultimately fits into the framework above. The B-1
through B-7 items are findings we have high confidence about; the
B-Audit ❓ rows are the unfinished work.

The right discipline going forward:

- New impl-touching change → re-walk B-Audit and confirm no premise
  becomes a fresh ❓ or ❌.
- New spec axiom → add a row to B-Audit (or one of B-Audit.A–F)
  identifying which impl-side enforcement backs it. If none does,
  flag as a new B-N.
- Closing a B-N → flip the corresponding B-Audit ❓/❌ row to ✅.

The next concrete step in this discipline is to walk every ❓ row
above against `signer.ts`, `validation.nr`, `TEEPortal.sol`, and
`oxide_tee_contract/main.nr`, and convert each to ✅ or a new B-N.
This is a 2–3 day impl audit, separate from any single Lean change.

---

## Summary of trust assumptions

| Layer                     | What the spec assumes                                                                                                       | Where it's enforced today                                                               | Gap?                      |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | ------------------------- |
| Lean core                 | `propext`, `Quot.sound`, `Classical.choice`                                                                                 | Lean kernel                                                                             | No                        |
| Cryptographic             | `sha256_collision_free`, `poseidon2_collision_free`, `grumpkin_schnorr_unforgeable`, `ecdsa_unforgeable`, `merkle_monotone` | Standard cryptographic assumptions                                                      | No                        |
| Committee                 | `committee_nullifier_uniqueness` (C1), C2–C5 implicit                                                                       | Aztec rollup state-transition function                                                  | Out of scope              |
| Noir verifier             | `forced_exit_verifier_sound`                                                                                                | Circuit doesn't exist (B-7)                                                             | **Yes**                   |
| TEE Schnorr / extraction  | `EnclaveNoteValid`, `enclave_note_valid_implies_legit`, etc.                                                                | Should be: trusted-side extractor with verification                                     | **Yes** (B-1)             |
| `tee_notes` faithfulness  | `NoteLegitInvariant`, Milestone B's burn-tx witness                                                                         | Should be: trusted-side extractor; today neither rollup nor circuit nor PXE enforces it | **Yes** (B-1)             |
| Signer registry           | `enclave_pk_registered_at` at the right anchor                                                                              | Impl reads at PXE head, not operation anchor                                            | **Yes** (B-3, S-1)        |
| Forced-exit anchor        | non-inclusion at frozen archive root                                                                                        | Impl checks at operation anchor                                                         | **Yes** (B-4, S-2)        |
| TEE discipline            | "TEE only signs Legit notes"                                                                                                | §0 trust footprint assumption                                                           | Out of scope (assumption) |
| Test escape               | no `add_approved_signer_unchecked`                                                                                          | Currently present in `main.nr`                                                          | **Yes** (B-2, P-1)        |
| TEE spend-time discipline | TEE enforces every premise of `Legit.spend` / `EnclaveSpendValid` at the moment it issues a NOTE-domain Schnorr             | TEE off-chain code in `signer.ts` — partially verified; many ❓ rows in B-Audit.B/E      | **Partial** (see B-Audit) |
| TEE claim-time discipline | TEE enforces every premise of `Legit.claim` / `EnclaveClaimValid` at the moment it issues a claim attestation               | TEE off-chain code in `signer.ts` — many ❓ rows in B-Audit.A/E                          | **Partial** (see B-Audit) |
| TEE exit-time discipline  | TEE enforces every premise of `LegitExit.exit` / `EnclaveExitValid` at the moment it issues an EXIT cosig                   | TEE off-chain code in `signer.ts` — many ❓ rows in B-Audit.C/E                          | **Partial** (see B-Audit) |

The spec's Lean theorems hold under the rows marked "no gap" + the
out-of-scope assumptions. The rows marked "yes gap" or "partial" are
exactly Part B. Closing all of Part B (specific known gaps + the
B-Audit ❓ rows converted to ✅) makes `theorem authentication`
non-vacuous on the production deployment.

The "partial" rows for TEE spend/claim/exit-time discipline are the
broader scope the user pointed out: each premise of every spec-level
structural definition must map to a specific impl-side check. The
B-Audit section above enumerates the per-premise mappings; ❓ rows are
unverified and could surface new gaps when checked against impl.
