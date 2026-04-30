# Oxide Formal Verification TODO

## Stance: adversarial verification, not validation

The point of this exercise is to **try to break the Oxide design**.
We are not building a rubber stamp; we are looking for
soundness gaps. The Lean proof effort is the most rigorous form of
adversarial review available — every step that goes through
forecloses one class of attack, and every step that *fails to go
through* is a discovery.

A proof obligation that resists discharge is a result. Specifically,
when working any milestone:

- **Stop and flag** if a sub-goal is unprovable from the available
  axioms, and the only path to closing it requires adding an axiom
  that essentially assumes what we want to prove (a circular axiom)
  or contradicts something else in the model.
- **Stop and flag** if the proof structure forces a non-obvious
  hypothesis on the spec — that hypothesis is a hidden requirement
  the design depends on, and it should be made explicit.
- **Stop and flag** if the implementation (in `yarn-project/` /
  `noir-projects/` / `l1-contracts/`) diverges from the spec in a
  way that breaks an assumed invariant. FORMAL_SPEC §12 lists the
  known divergences (S-1, S-2, P-1); the proof effort routinely
  surfaces more.
- **Stop and flag** if a milestone reveals an attack: a concrete
  trace `τ` that satisfies `WellFormedTrace τ` but for which the
  intended invariant fails.

When in doubt: prefer reporting the obstacle to inventing an axiom
to plow through it. The trust footprint of `bridge_solvency` is
small precisely because Steps 0–6 either grounded each axiom in
genuine cryptographic / committee assumptions, or stopped and asked.
The injection plan below preserves that discipline — every milestone
notes the specific failure modes that should trigger a stop.

A few candidate adversarial outcomes the injection-form effort
*could* surface:

- **Cosig-tx ambiguity** (Milestone B): if a single chained-Schnorr
  cosig can satisfy two distinct burn txs in the archive, the
  injection breaks — different exits could share inputs.
- **Spend-arm legitimacy gap** (Milestone D): if `T_l2_block` can
  produce a created note that doesn't satisfy `Legit` at the
  post-state, the trace can mint money out of thin air. Most likely
  surface for this would be the `add_approved_signer_unchecked`
  test escape (P-1) leaking into prod, but the formalization should
  also surface any subtler legitimacy hole.
- **Recipient binding gap** (Milestone E): if the cosig's
  `signed_commitment = exit.message_hash` can be satisfied with a
  different `(recipient, amount)` than the L1 outbox decodes, the
  bridge pays the wrong address.
- **Cross-path overlap** (Milestone F + G): if a burn tx's
  nullifiers can fail to land in the frozen archive, the same
  balance can be recovered via both `T_recover_msg` and
  `T_recover_notes` — double-spend.
- **Replay-set bypass** (Milestone G): if two distinct successful
  releases can share a replay-set identifier, L8a/L8b/L6a's
  monotonicity is illusory.

If the design is sound, the proofs go through. If it isn't, the
proofs fail at one of the above points (or somewhere we didn't
predict), and we have a concrete attack vector to report upstream.

---

## Status

`formal/Oxide/Oxide.lean` proves the **numerical-corollary form** of
FORMAL_SPEC §8:

```text
∀ τ, WellFormedTrace τ →
     τ.initial.portal.locked = 0 →
     actualReleased τ ≤ depositedSum τ
```

Trust footprint of `bridge_solvency`: `propext` and `Quot.sound` only
(Lean core).

This is value conservation — "the bridge cannot pay out more than has
been deposited in aggregate." It does **not** establish
authentication: that every release goes to the **rightful owner of a
legit note chain** — i.e. whoever currently controls a note that
traces, through any number of honest L2 transfers, back to an honest
L1 deposit. The full §8 statement requires that, in the form of an
injection from releases to disjoint legitimate-exit chains.

The notion of "rightful owner" here is exactly the conclusion of the
`Legit` inductive predicate (FORMAL_SPEC §7, `Oxide.lean` line 1026):

- **`Legit.claim`** — base case: a note minted directly from an
  honest L1 deposit (the depositor's stealth-tag receives the note).
- **`Legit.spend`** — inductive step: a note created by a TEE-attested
  L2 operation whose input notes are themselves `Legit` and whose
  conservation balances. This is the transfer arm — a transfer
  recipient's new note is `Legit` because the sender's input note
  was `Legit` and the operation conserved value (possibly leaving a
  change note for the sender, also `Legit`).

So "rightful owner" subsumes both original depositors and any
recipient who received notes through a chain of TEE-attested L2
transfers. The plan below threads `Legit`'s structural induction
through the trace; the `T_l2_block` case in Milestone D applies both
L1a (for `Legit.claim`-spawned notes) and L1b (for `Legit.spend`-
spawned notes), so transfer recipients are covered by the same
machinery as direct depositors.

---

## Plan: prove the injection form of §8 (authentication)

### Goal (or counter-example)

```text
∀ τ, WellFormedTrace τ →
     τ.initial.portal.locked = 0 →
     ∃ φ : releases τ → LegitExit-witnesses,
        Function.Injective φ
      ∧ ∀ r ∈ releases τ,
          (φ r).recipient = r.recipient
        ∧ (φ r).amount    = r.amount
        ∧ pairwise_disjoint_inputs (φ r) (φ r')   for r ≠ r'.
```

If the design is sound, this proof goes through and `bridge_solvency`
upgrades from "no money created" to "no money diverted." If it
**isn't** sound, this is exactly where the breakage surfaces — at
which milestone, in what form, and what attack does it correspond to.

The conditional lemmas `L5_l1withdraw_legit_exit`,
`recover_msg_legitimacy`, `recover_notes_legitimacy`, and
`L6_partition_disjoint_inputs` are *staged* for this — they accept
the trace-IH-supplied witnesses as hypotheses. The work below
discharges those hypotheses by expanding the model and threading the
right invariants through `WellFormedTrace`. **Each milestone is also a
checkpoint: if the work cannot be completed without an axiom that
amounts to assuming the conclusion, the underlying design has a
gap.**

### Why this is harder than the numerical corollary

Numerical corollary: each `Step`'s apply function locally preserves
`actualReleased + locked = depositedSum + initial.locked`. Pure Nat
arithmetic; no cross-step reasoning beyond the IH.

Injection form: each release step must be *matched to a specific
historical chain of L2 events*. Recovering that chain requires:

1. Linking the L1-visible cosig to a specific L2 burn tx
   (currently the cosig binds an existential over `(token,
   req_nulls, tee_notes, exits)`; we need to identify the tx that
   actually emitted those logs).
2. Walking the trace backward to find the creation events for each
   input note in the burn tx's `oxideTeeRequiredNullifiers`.
3. Tracking per-note legitimacy throughout the trace so input notes
   are `Legit s_op` at the operation state.
4. Threading pairwise-distinctness through the trace so that φ-images
   from earlier release steps don't collide with new ones.

Each step below is one slice of this.

---

### Milestone A — Expose tx_effects private logs

Done? [X]

**Where**: `formal/Oxide/Oxide.lean`, `TxEffects` structure (§1, ~line 423).

**What**: Add four fields to `TxEffects` corresponding to the four DA
logs that bind the cosig preimage to the burn tx:

```lean
structure TxEffects where
  block_hash             : BlockHash
  nullifiers             : List Nullifier
  notes                  : List Field
  l2_to_l1_msgs          : List Hash
  -- New (TODO injection-A):
  tee_required_nullifiers : List Nullifier   -- oxideTeeRequiredNullifiers
  tee_notes               : List Field        -- oxideTeeNotes (siloed hashes)
  tee_metadata            : Option (Field × Field × BlockHash)
                                              -- (signer pkX/pkY, metadata anchor)
  tee_exit_message_hashes : List Hash         -- oxideTeeExitMessageHashes
deriving Inhabited
```

Wire the existing opaque atoms `has_log_*` (§6) to projections of
these fields:

```lean
def has_log_tee_notes (tx : TxEffects) (n : Field) : Prop :=
  n ∈ tx.tee_notes
def has_log_required_nullifiers (tx : TxEffects) (rs : List Nullifier) : Prop :=
  rs = tx.tee_required_nullifiers
def has_log_metadata (tx : TxEffects) (signer : Field × Field) (anc : BlockHash) : Prop :=
  tx.tee_metadata = some (signer.1, signer.2, anc)
def has_log_exit_message_hashes (tx : TxEffects) (hs : List Hash) : Prop :=
  hs = tx.tee_exit_message_hashes
```

(Currently they are `opaque ... → Prop` with no body.)

**Side effects**: Removes opacity around `EnclaveNoteValid` /
`EnclaveSpendValid`. May surface adjustments to `EnclaveSpendValid.monotone`
since `has_log_*` become state-independent (good — they were already
expected to be).

**Adversarial check**: this milestone is mostly mechanical, but
**stop and flag** if any of these surface:
- An existing proof breaks because the new concrete `has_log_*`
  body contradicts an implicit assumption made in §6 / §7
  (suggests the opaque atoms were hiding an inconsistency).
- The four `tee_*` fields are insufficient to capture what L5 / L6
  need (suggests the §6 atoms are weaker than the design assumes —
  i.e. the L1 cosig doesn't actually bind enough to recover the
  operation context).
- Wiring `has_log_metadata` to `tee_metadata` requires a
  non-obvious tuple shape (e.g. the implementation packs more than
  `(signer, anchor)` into the metadata log; the design needs to
  account for that).

**Effort**: 0.5 day. Mostly mechanical, but requires checking every
use-site of the four atoms.

---

### Milestone B — Burn-tx witness for the chained cosig

Done? [ ]

**Goal**: From `EnclaveFinalValid s ctx`, produce a `TxHash txh` such
that `s.l2.tx_effects txh`'s `tee_*` logs match the chained Schnorr's
existential witnesses.

**Approach**: The chained Schnorr (`tee_sign_exit_chained_ok`)
existentially commits to `(token, req_nulls, tee_notes, exits)`. By
poseidon2 collision-freeness (A2) plus
`grumpkin_schnorr_unforgeable` (A1g), these are uniquely determined
by `(metadata_anchor, h_exit, signer, sig)`. The cosig's
`metadata_anchor` is in the archive at `archive_root` (via
`archive_contains_block`). Each block in the archive corresponds to a
list of tx_hashes (model expansion) — one of those txs has matching
`tee_metadata = some (signer.1, signer.2, metadata_anchor)`.

**Required**: a new structural hypothesis or axiom

```lean
axiom block_contains_tx_with_metadata :
  ∀ (β : BlockHash) (l2 : L2Trusted)
    (signer : Field × Field) (anc : BlockHash),
    β ∈ l2.archive →
    -- "if some tx in any committed block has this metadata, we can
    -- name its TxHash"
    (∃ txh : TxHash, (l2.tx_effects txh).tee_metadata =
                       some (signer.1, signer.2, anc)) →
    ∃ txh : TxHash, (l2.tx_effects txh).tee_metadata =
                      some (signer.1, signer.2, anc)
```

This is essentially a Skolemization axiom — committee correctness (C1-C5)
guarantees the tx is in the rollup, but the formalization needs an
explicit witness.

Or, a stronger but cleaner approach: expand `BlockHash` to expose
its `tx_hashes : List TxHash` field, and `archive` to track
`block → tx_hashes` mappings. This is more work but eliminates the
Skolemization axiom.

**Decision point**: choose Skolem axiom vs. structural model expansion.
Skolem is faster; structural is cleaner and discharges
`block_contains_tx_with_metadata` from `committee_*` rules.

**Effort**: 1-2 days for Skolem; 3-5 days for structural.

---

### Milestone C — Operation-context recovery

Done? [ ]

**Goal**: From a burn tx `txh` and its logs, construct
`op : OperationContext` such that:

- `op.spend.input_notes`: list of notes whose siloed nullifiers are
  in `(tx_effects txh).tee_required_nullifiers`, minus deposit-side
  nullifiers.
- `op.created`: list of notes whose siloed hashes are in
  `(tx_effects txh).tee_notes`.
- `op.exits`: list of `ExitMsg`s whose `message_hash`es are in
  `(tx_effects txh).tee_exit_message_hashes`.
- `op.deposits`: list of `ClaimInputs` whose `required_nullifier`s
  are in `tee_required_nullifiers` (the residual after subtracting
  input-note nullifiers).
- `op.signer`: `(tx_effects txh).tee_metadata.signer`.
- `op.spend.anchor`: `(tx_effects txh).tee_metadata.anchor`.

**Required helpers**:

- `recover_input_notes : (txh : TxHash) → (l2 : L2Trusted) → List AssertedNote`
  — given the tx's `tee_required_nullifiers`, walk the trace
  backward to find the source notes. Each nullifier was emitted by
  some prior tx whose creation event minted the source note.
  Effectively a reverse lookup `nullifier → AssertedNote` over the
  trace's accumulated notes.
- `recover_created_notes : (txh : TxHash) → (l2 : L2Trusted) → List AssertedNote`
  — the notes whose siloed hashes are in `tee_notes`. (Can identify
  the note from the post-tx state's `notes` list.)
- `recover_exits : (txh : TxHash) → (l2 : L2Trusted) → List ExitMsg`
  — the exit messages whose hashes are in `tee_exit_message_hashes`,
  cross-referenced with `tx_effects.l2_to_l1_msgs` to recover the
  preimage `(recipient, amount)` via the canonical-exit-hash binding
  (Milestone E).

**Subtle point**: `recover_input_notes` needs the trace's "note
ledger" (Milestone D) to map nullifiers back to notes. We can't
recover notes from `nullifier_of_note` directly — that's a hash; we
need an inverse.

**Effort**: 2-3 days. The reverse lookups need careful trace-position
tracking.

---

### Milestone D — Per-trace note legitimacy invariant

Done? [ ]

**Goal**: Strengthen `WellFormedTrace` (or add a parallel inductive
`LegitTrace`) carrying:

```lean
inductive LegitTrace : Trace → Prop where
  | nil (s : GlobalState) : LegitTrace ⟨s, []⟩
  | snoc (τ : Trace) (t : Transition) (s_next : GlobalState) :
      LegitTrace τ →
      Step τ.lastState t s_next →
      -- For T_l2_block: every newly-created note in tx_effects is Legit s_next.
      -- For other steps: the invariant transports unchanged.
      (∀ txh : TxHash, ∀ silo_hash ∈ (s_next.l2.tx_effects txh).tee_notes,
          ∃ n, silo n = silo_hash ∧ Legit s_next n) →
      LegitTrace ⟨τ.initial, τ.steps ++ [(t, s_next)]⟩
```

**Discharge per step**:

- `T_deposit, T_freeze, T_register_pk`: no new tx_effects ⇒ invariant
  trivially preserved.
- `T_l2_block kpi l2_after`: the L2 block applies one or more txs.
  For each tx, dispatch on its kind:
  * **claim tx** (deposit consumed → new note minted): apply
    **L1a (`L1a_claim_legit`)** with the matching L1L2Msg + claim
    cosig to get `Legit l2_after n` for the minted note.
  * **transfer tx** (input notes spent → output notes created):
    apply **L1b (`L1b_spend_legit`)** with input legitimacy from
    the IH, the spend cosig, and the input nullifiers in
    `l2_after.nullifiers`, to get `Legit l2_after n` for each
    output (transfer-recipient and change). This is the case that
    propagates `Legit` along transfers — a recipient's note is
    `Legit` because the sender's note was `Legit` (IH).
  * **multicall** (claim + transfer combined): both L1a and L1b
    apply with `deposits ≠ []` in the spend.
  * **burn tx** (input notes spent → exit message emitted, possibly
    with change note): the change note (if any) gets `Legit` via
    L1b. The exit message itself is later promoted to `LegitExit`
    by `L5_assemble_legit_exit` at the corresponding `T_l1withdraw`
    step.
  In all sub-cases, input legitimacy is the IH at the pre-block
  state; `Legit.monotone` lifts each to `l2_after`.
- `T_l1withdraw, T_recover_msg, T_recover_notes`: portal-only changes
  ⇒ tx_effects unchanged ⇒ invariant transports.

**Required helper**: a per-`T_l2_block` step lemma "every created
note is Legit at the post-state". Currently L1b is conditional on
input legitimacy; the IH provides input legitimacy from prior
`LegitTrace` steps.

**Effort**: 2-3 days. Carrying the IH through 7 cases, with the
substantive work in `T_l2_block`.

---

### Milestone E — Canonical-exit-hash binding

Done? [ ]

**Goal**: Discharge L5's `h_canonical : exit.message_hash =
canonical_exit_hash exit.recipient exit.amount` from the burn tx's
`l2_to_l1_msgs` and the cosig's `signed_commitment`.

**Model expansion**: open up the L2 contract's `withdraw` flow.

```lean
-- L2 → L1 message preimage construction:
-- getWithdrawContentHash(recipient, amount)
--   = sha256_to_field(abi.encode("withdraw(address,uint256)", recipient, amount))
opaque getWithdrawContentHash : EthAddr → Nat → Hash

-- Identify with canonical_exit_hash:
axiom canonical_exit_hash_eq_getWithdrawContentHash :
  ∀ r a, canonical_exit_hash r a = getWithdrawContentHash r a
```

Then a per-burn-tx invariant (provable via committee correctness):
the burn tx's `l2_to_l1_msgs` contains `getWithdrawContentHash exit.recipient
exit.amount` for each `exit ∈ op.exits`. This binds `exit.message_hash`
to `(exit.recipient, exit.amount)` via sha256 collision-freeness.

**Required**: a small extension to `T_l2_block`'s premises requiring
that committee-derived `tx_effects` correctly populate
`l2_to_l1_msgs` from the L2 contract's `withdraw` calls. This is
already implicitly assumed (committee correctness §2 C2) but needs
to be made explicit.

**Effort**: 1-2 days.

---

### Milestone F — Frozen-archive nullifier-tree binding

Done? [ ]

**Goal**: Discharge `L6_partition_disjoint_inputs`'s
`frozen_nullifiers snap (nullifier_of_note n_msg) = true`
hypothesis for the recover_msg side.

**Model expansion**:

1. Define `frozen_nullifiers snap ν = true` to mean "ν was emitted
   in some tx_effects committed before the freeze epoch":

   ```lean
   def frozen_nullifiers (snap : FrozenSnap) (ν : Nullifier) : Prop :=
     ∃ txh : TxHash, ∃ epoch_of_tx ≤ snap.epoch_number,
       ν ∈ (...txh's epoch's tx_effects...).nullifiers
   ```

   This requires modelling the per-tx epoch — currently `TxEffects`
   doesn't track which checkpoint/epoch it landed in. Add an
   `epoch : Nat` field to `TxEffects` (or to the archive's structure).

2. For `T_recover_msg`: the burn tx that emitted the outbox message
   ran in an epoch ≤ `snap.epoch_number` (per
   `Step.recover_msg`'s `epoch ≤ snap.epoch_number` premise). Its
   `tx_effects.nullifiers` are therefore in the frozen snapshot.

**Required**: per-tx epoch tracking + a `Step.recover_msg` premise
"the outbox leaf at `(epoch, leafIdx)` corresponds to a tx whose
epoch is `epoch`".

**Effort**: 1-2 days.

---

### Milestone G — Pairwise distinctness of φ-images

Done? [ ]

**Goal**: Strengthen the trace IH so that any two prior φ-images use
**disjoint input nullifier sets**. This is what makes `Function.Injective φ`
a meaningful claim — distinct releases ↦ structurally distinct chains.

**Decomposition**:

- **Same-path replay-set monotonicity** (already in tree):
  - L8a: distinct successful `T_l1withdraw` ⇒ distinct
    `ExitFinalDigest`.
  - L8b: distinct successful `T_recover_notes` ⇒ disjoint nullifier
    lists.
  - L6a: distinct successful `T_recover_msg` ⇒ distinct outbox leaves.

- **Distinct identifier ⇒ distinct chain**:
  - For `T_l1withdraw`: distinct `ExitFinalDigest` = distinct
    `(archive_root, withdrawal_digest, message_hash)`.
    Chain-distinctness follows because two distinct digests with
    overlapping inputs would require the same `tee_required_nullifiers`
    set (by Milestone C's recovery), which forces the same chained
    Schnorr preimage (poseidon2 collision-freeness), hence the same
    digest — contradiction.
  - For `T_recover_msg`: distinct outbox leaves correspond to
    distinct burn txs (committee tx-uniqueness), hence distinct input
    notes.
  - For `T_recover_notes`: clause (iii) of `forced_exit_verifier_sound`
    says the inputs' nullifiers exactly match the public-input set;
    distinct public-input sets (L8b) ⇒ disjoint inputs.

- **Cross-path disjointness**:
  - Pre-freeze (`T_l1withdraw`) vs. post-freeze (`T_recover_*`):
    pre-freeze releases have `s.portal.freeze = none`; post-freeze
    have `s.portal.freeze = some snap`. The trace order forces
    freeze after all `T_l1withdraw`s — so input notes used by
    `T_l1withdraw` are L2-spent (in `s.l2.nullifiers` at the
    pre-freeze state), but `forced_exit_verifier_sound` clause (v)
    requires recover_notes inputs to be **non-included** in the
    frozen archive. By Milestone F, "L2-spent at pre-freeze" implies
    "in frozen snapshot's nullifier tree", so the two sets are
    disjoint.
  - `T_recover_msg` vs. `T_recover_notes`: covered by
    `L6_partition_disjoint_inputs` once Milestone F discharges the
    recover_msg side's frozen-archive hypothesis.

**Required**: an explicit pairwise-distinctness invariant alongside
the φ extension.

**Effort**: 2-3 days. The cross-path bookkeeping is fiddly but
mostly composes existing lemmas.

---

### Milestone H — Compose into the injection theorem

Done? [ ]

**Goal**: State and prove

```lean
theorem bridge_solvency_injection :
    ∀ (τ : Trace),
      WellFormedTrace τ →
      LegitTrace τ →
      τ.initial.portal.locked = 0 →
      ∃ φ : ReleaseEvent → Option { e : ExitMsg // LegitExit τ.lastState e },
        (∀ r ∈ releases τ, ∃ w, φ r = some w
            ∧ w.val.recipient = r.recipient
            ∧ w.val.amount    = r.amount) ∧
        (∀ r₁ r₂, r₁ ≠ r₂ → r₁ ∈ releases τ → r₂ ∈ releases τ →
            φ r₁ ≠ φ r₂)
```

**Structure**: induction on `WellFormedTrace τ`. At each release
step:

- `T_l1withdraw`: apply `L5_l1withdraw_legit_exit` with witnesses
  from C+D+E. Extend φ. Disjointness from prior images by G.
- `T_recover_msg`: apply `recover_msg_legitimacy` similarly.
- `T_recover_notes`: apply `recover_notes_legitimacy` (already
  unconditional). Extend φ. Disjointness via L6_partition + G.

Non-release steps preserve φ.

**Effort**: 1-2 days, given A-G are landed.

---

### Estimated total effort

| Milestone | Work                                  | Effort   | Risk                                                  |
| --------- | ------------------------------------- | -------- | ----------------------------------------------------- |
| A         | tx_effects private logs               | 0.5 day  | low                                                   |
| B         | burn-tx witness for cosig             | 1-5 days | **high — Skolem vs. structural is a real choice**     |
| C         | operation-context recovery            | 2-3 days | medium — reverse lookups need trace-position tracking |
| D         | LegitTrace invariant                  | 2-3 days | medium — `T_l2_block` case is substantive             |
| E         | canonical-exit-hash binding           | 1-2 days | low                                                   |
| F         | frozen-archive nullifier-tree binding | 1-2 days | medium — needs per-tx epoch tracking                  |
| G         | pairwise distinctness                 | 2-3 days | medium — cross-path bookkeeping                       |
| H         | compose injection theorem             | 1-2 days | low (composition only)                                |

**Total**: ~10-20 days of careful Lean work, gated on a decision at
B.

### Resulting trust footprint (injection form)

`#print axioms bridge_solvency_injection` would list:

- **Lean core**: `propext`, `Quot.sound`, `Classical.choice` (for the
  injection's existential).
- **Cryptographic**: `sha256_collision_free`, `poseidon2_collision_free`,
  `grumpkin_schnorr_unforgeable`, `ecdsa_unforgeable`, `merkle_monotone`.
- **Committee**: `committee_nullifier_uniqueness`.
- **Noir verifier**: `forced_exit_verifier_sound`.
- **Monotonicity** (each provable once its companion §6 atom expands):
  `enclave_pk_registered_monotone`, `ancestor_effects_proof_monotone`,
  `ancestor_chain_monotone`.
- **Possibly new**: `block_contains_tx_with_metadata` (if Skolem path
  is taken at B), `canonical_exit_hash_eq_getWithdrawContentHash`
  (Milestone E).

If structural model expansion is taken at B, the Skolem axiom drops
out. If Step 2's atom expansion is fully completed (closing the three
monotonicity axioms), those drop out too.

---

## Related future work (not on the critical path)

### §6 atom expansion (closes the three monotonicity axioms)

The four §6 monotonicity axioms (`enclave_pk_registered_monotone`,
`ancestor_effects_proof_monotone`, `ancestor_chain_monotone`, and
the new `public_data_root_of_in_archive`) are still load-bearing for
`Legit.monotone` / `LegitExit.monotone`. Expanding the corresponding
§6 atoms (the Merkle-proof bodies) discharges each axiom once the
model exposes the public-data subtree and archive-tree structures.

This is independent of the injection-form plan — the injection form
will still depend on these axioms (or their expanded proofs) via
`Legit.monotone`.

**Effort**: 3-5 days, surfaces implementation asymmetries.

### Implementation catch-up (FORMAL_SPEC §12)

The proof's threat model assumes the spec-correct enforcement of
several checks the implementation currently skips:

- **S-1**: signer-registry read at operation anchor (Merkle proof
  against `BlockHeader.publicDataTree.root`), not PXE head.
  Highest-leverage fix; one-line spec change in
  `signer.ts:508`/`732` + `validation.nr:166-172`.
- **S-2**: forced-exit non-inclusion at frozen archive root, not
  operation anchor. One-line patch in `signForcedExitFinalization`
  (`signer.ts:801-805`).
- **P-1**: remove `add_approved_signer_unchecked` test escape
  (`main.nr:58-61`).

These are implementation bugs the spec exposes. Closing them doesn't
change anything in `formal/Oxide/Oxide.lean`, but is needed for the
implementation to match the proof's threat model.

### Noir circuit for FORCED_EXIT_VERIFIER

`forced_exit_verifier_sound` is currently a spec axiom; the actual
Noir circuit doesn't exist in-tree (only the `IVerifier` interface
+ `MockForcedExitVerifier.sol`). Building the circuit and showing it
implements the axiom's contract is a separate engineering task — it
doesn't change the formal proof but is necessary for the
implementation to inherit the proof's guarantees.
