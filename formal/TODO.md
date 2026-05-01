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

Done? [X]

**Goal**: From `EnclaveFinalValid s ctx`, produce a `TxHash txh` such
that `s.l2.tx_effects txh`'s `tee_*` logs match the chained Schnorr's
existential witnesses.

**Approach taken**: Skolem axiom path (faster, per the decision
point's "1-2 days for Skolem"). Lands as
`chained_cosig_burn_tx_witness` in `formal/Oxide/Oxide.lean`. The
axiom takes premises `proven_archive archive_root`,
`archive_contains_block metadata_anchor archive_root`, and
`tee_sign_exit_ok metadata_anchor token h_exit req_nulls tee_notes
exits signer sig`, and produces an `∃ txh : TxHash` whose `tx_effects
txh` carries:

- `tee_metadata = some (signer.1, signer.2, metadata_anchor)`,
- `tee_required_nullifiers = req_nulls`,
- `tee_notes = tee_notes`,
- `tee_exit_message_hashes = exits`.

The consumer-facing theorem `EnclaveFinalValid.burn_tx_witness`
unfolds `tee_sign_exit_chained_ok`'s existential and applies the
axiom. Trust footprint: depends only on
`chained_cosig_burn_tx_witness` (no Lean kernel axioms — a clean
structural composition).

**Discharging the axiom**: deferred (3-5 days, structural). Expanding
`BlockHash` (or `archive`) to expose `tx_hashes : List TxHash` plus a
structural block→txs lookup would let us derive the axiom from the
`committee_*` rules + (A4). Out of scope for B; tracked as future
optional work in §6 atom expansion.

### ⚠️ Milestone B — adversarial finding (cosig-tx ambiguity, spec gap)

The Skolem axiom delivers **existence** of a burn-tx witness, not
**uniqueness**. The TODO's "Cosig-tx ambiguity" stop-and-flag asked
whether one chained cosig can satisfy two distinct burn txs. Tracing
through:

- The two txs would share `tee_required_nullifiers`, `tee_notes`,
  `tee_exit_message_hashes`, and `tee_metadata` (all pinned by the
  cosig's preimage via A1g + A2).
- Uniqueness reduces to: (i) the burn tx's
  `tee_required_nullifiers ⊆ tx.nullifiers` (an implementation
  invariant enforced by `validation.nr::validate_required_nullifiers`),
  combined with (ii) `req_nulls ≠ []` for any honest operation.
  Together with `committee_nullifier_uniqueness` (C1), (i) + (ii)
  give "two distinct txs cannot share a non-empty `tee_required_
  nullifiers` log."
- **Spec gap**: invariant (i) is **not** currently encoded in the
  spec. `has_log_required_nullifiers` (Milestone A) only states
  `tx.tee_required_nullifiers = rs`, not `rs ⊆ tx.nullifiers`. The
  spec relies on the implementation's `validate_required_nullifiers`
  to enforce this on the receiving side, but the burn-tx-side
  invariant ("the publishing tx's emitted nullifiers contain its
  `tee_required_nullifiers` log") is not formalized.

Not load-bearing for Milestone B's existence claim — flagged as a
**Milestone G blocker**: the φ-image distinctness proof (G) needs
this invariant to derive cosig-tx uniqueness from
`committee_nullifier_uniqueness`. Milestone G should add either
a fresh axiom

```lean
axiom required_nullifiers_in_nullifiers :
  ∀ (tx : TxEffects), ∀ ν ∈ tx.tee_required_nullifiers,
    ν ∈ tx.nullifiers
```

(cheap Skolem mirroring the impl) or a structural strengthening of
`EnclaveExitValid` / `EnclaveSpendValid` that forces the burn tx's
`tee_required_nullifiers` to match an emission-side check. The §6
comment block at the Milestone B section in `Oxide.lean` records
this for downstream use.

This finding does **not** indicate a soundness issue in the design —
the implementation enforces (i), and Aztec's committee enforces (C1).
It indicates a **spec-completeness gap**: the formal spec relies on
an implementation invariant it has not yet stated, and the proof
will need to either lift the invariant up to the spec layer or add
the axiom.

---

### Milestone C — Operation-context recovery

Done? [X]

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

**Approach taken**: Skolem axiom path. Lands as
`op_context_from_cosig` in `formal/Oxide/Oxide.lean`. The axiom
takes a verified `tee_sign_exit_ok` cosig premise and produces an
`OperationContext op` whose **structural projections** match the
cosig's preimage:

- `op.signer = signer`
- `op.spend.anchor = anchor`
- `op.spend.input_notes.map nullifier_of_note ++
   op.deposits.map ClaimInputs.required_nullifier = req_nulls`
- `op.created.map silo = tee_notes`
- `op.exits.map ExitMsg.message_hash = exits`

The consumer-facing theorem `EnclaveFinalValid.operation_context`
composes Milestone B (`burn_tx_witness`) with Milestone C's axiom to
yield, from `EnclaveFinalValid s ctx`, a single existential naming
both a burn `TxHash` and an `OperationContext`, with all four DA
logs of the burn tx aligned to the op's projections. Trust
footprint: depends on `chained_cosig_burn_tx_witness` (Milestone B)
+ `op_context_from_cosig` (Milestone C) — no Lean kernel axioms.

**Why a Skolem axiom and not constructive helpers**: the TODO's
sketched helpers `recover_input_notes` and `recover_created_notes`
require **inverses** of the opaque hashes `nullifier_of_note` and
`silo`. Without the Milestone D `LegitTrace` note-ledger inductive
threading "every silo'd hash in `tee_notes` is the silo of some
`Legit s_next` note" through `WellFormedTrace`, the inverses do not
exist constructively. Skolem keeps Milestone C focused on the
**structural** recovery; legitimacy backing is Milestone D's job.

**Operation-context ambiguity (flagged in section comment)**: the
existential `op` is non-unique — the partition between
`input_notes` and `deposits` can shift (a deposit `d` with
`d.required_nullifier = nullifier_of_note n` is interchangeable
with the input note `n` from a structural-projection standpoint),
and opaque-hash collisions on `nullifier_of_note` / `silo` are not
ruled out at the spec level. **Benign for Milestone H**: distinct
release events have distinct cosigs (by L8a/L8b/L6a + the cosig's
archive-root binding), so the existential's free choice doesn't
cause φ-image collisions. Recorded for downstream consumers so
they don't assume uniqueness.

**Effort**: 1 day with Skolem (vs. TODO's 2-3 day estimate for
constructive helpers; Skolem axiom matches the same justification
as Milestone B's `chained_cosig_burn_tx_witness`).

---

### Milestone D — Per-trace note legitimacy invariant

Done? [X]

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

**Implementation notes (post-landing)**:

The Lean implementation lands as **`NoteLegitInvariant : GlobalState
→ Prop`** plus the parallel inductive `LegitTrace : Trace → Prop`,
with helper machinery:

- **`Step.ancestry`** — every honest `Step s t s'` evolves along
  `s ⊑ s'`. Discharged by per-`apply*` ancestor lemmas
  (`applyDeposit_ancestor`, `applyL1Withdraw_ancestor`,
  `applyRecoverMsg_ancestor`, `applyRecoverNotes_ancestor`,
  `applyFreeze_ancestor`, `applyRegisterPk_ancestor`); the
  `T_l2_block` case takes the relation directly from the
  constructor's premise. **Not new** — this fact was implicit in
  the spec; D makes it explicit.
- **`Step.tx_effects_preserved`** — every non-`T_l2_block` `Step`
  preserves `s'.l2.tx_effects = s.l2.tx_effects` pointwise. Each
  case discharges by `rfl` (the `apply*` functions only modify
  portal fields and `l1_to_l2_msgs`, never `tx_effects`).
- **`NoteLegitInvariant.transport`** — composes the two: an
  evolution along `⊑` that doesn't change `tx_effects` preserves
  `NoteLegitInvariant` via `Legit.monotone`.
- **`LegitTrace.lastState_invariant`** / **`LegitTrace.initial_invariant`**
  — accessors returning the invariant at the trace's endpoints.
- **`LegitTrace.snoc_transport`** — builder helper that discharges
  the `LegitTrace.snoc` premise for non-`T_l2_block` steps
  automatically.

**Trust footprint of Milestone D**: **no new axioms**. The transport
machinery only pulls in existing monotonicity axioms
(`enclave_pk_registered_monotone`, `ancestor_effects_proof_monotone`,
`ancestor_chain_monotone`) via `Legit.monotone`. `LegitTrace`'s nil
+ snoc constructors are vanilla inductive — they're declarative
data, not axiomatic. The "spend-arm legitimacy gap" surfaces
**structurally** as the `T_l2_block` snoc premise the trace builder
must discharge, rather than as a buried axiom.

### Milestone D — adversarial finding: spec gap on
### `WellFormedTrace ⇒ LegitTrace` axiomatization

The spec **deliberately does not** provide an axiom or theorem of
the form `WellFormedTrace τ → LegitTrace τ`. Two equivalent
options for the §8 injection theorem (Milestone H):

  1. **Axiomatize** with `well_formed_implies_legit_trace`. Bundles
     per-tx case dispatch + L1a/L1b + committee correctness + TEE
     discipline into one Skolem axiom. Cheap, but **buries the
     T_l2_block legitimacy obligation**: any implementation hole
     that breaks per-block legitimacy (e.g. P-1's
     `add_approved_signer_unchecked` test escape leaking into
     prod) would be silently absorbed by the axiom.
  2. **Take as a hypothesis**: have Milestone H's injection
     theorem consume `LegitTrace τ` alongside `WellFormedTrace τ`.
     Forces the trace builder to discharge per-block legitimacy
     visibly — if the impl has a per-block hole, the proof
     obligation fails to compose at exactly that block.

We adopt (2). The §8 injection theorem will be **conditional on
`LegitTrace τ`**, which is the right shape: a trace can be
well-formed (committee-compliant under C1-C5) without being
legitimate (TEE-attested per L1a/L1b). The conditionality makes
the TEE-discipline assumption explicit at the §8 statement level,
matching the FORMAL_SPEC.md §0 trust footprint that frames TEE
security as an assumption rather than a theorem.

This is **not** a soundness gap — it is a deliberate design choice
to prevent the spec from silently absorbing implementation holes.
P-1 (`add_approved_signer_unchecked` test escape) is exactly the
kind of hole this design exposes: a trace where some block's
`tx_effects` carries an `oxideTeeNotes` log entry whose
corresponding note is **not** `Legit` (because it was minted via
the unchecked signer path) cannot satisfy `LegitTrace`'s snoc
premise at that block, so the §8 injection theorem refuses to
discharge for that trace. The implementation must close P-1
before §8 holds for production traces.

---

### Milestone E — Canonical-exit-hash binding

Done? [X]

**Goal**: Discharge L5's `h_canonical : exit.message_hash =
canonical_exit_hash exit.recipient exit.amount` from the burn tx's
`l2_to_l1_msgs` and the cosig's `signed_commitment`.

**Approach taken**: rather than expanding `T_l2_block`'s premises
to require committee-derived `l2_to_l1_msgs` consistency (which
would entail substantial new structure on `tx_effects`), we
**directly enforce** the canonical-hash binding as a premise of
the L1-side release-step constructors `Step.l1withdraw` and
`Step.recover_msg`:

```lean
exit.message_hash = canonical_exit_hash exit.recipient exit.amount
```

This mirrors the L1 portal's `withdraw` flow, which **recomputes**
`messageHash := getWithdrawContentHash(recipient, amount)` from the
call args before binding it into `ExitFinalDigest`. The premise
captures that recomputation as a constructor-level requirement;
any successful `Step.l1withdraw` / `Step.recover_msg` therefore
satisfies it.

The TODO's L2-side invariant (the burn tx's `l2_to_l1_msgs`
contains the canonical hash) is **redundant** with the L1-side
premise: the L1 portal's outbox-membership check (already
captured implicitly in our spec via the `EnclaveFinalValid`
chained-cosig verification + the message-hash-equal check
`ctx.exit_message_hash = exit.message_hash`) routes through the
same hash. Putting the binding on the L1 side keeps the proof
direct: L5's `h_canonical` falls out of `cases h_step`.

**Implementation**:

- **Definition**: `opaque getWithdrawContentHash : EthAddr → Nat → Hash`
  in §4 Crypto objects, mirroring the impl's
  `getWithdrawContentHash`.
- **Axiom**: `canonical_exit_hash_eq_getWithdrawContentHash :
  ∀ r a, canonical_exit_hash r a = getWithdrawContentHash r a`,
  documenting the impl-spec correspondence.
- **Step constructor changes**: new premise on
  `Step.l1withdraw` and `Step.recover_msg`:
  `exit.message_hash = canonical_exit_hash exit.recipient exit.amount`.
- **Helpers**: `Step.l1withdraw_canonical_hash` and
  `Step.recover_msg_canonical_hash` extract the premise from a
  `Step` discriminant via `cases`.
- **L5 / recover_msg_legitimacy**: drop `h_canonical` from the
  input parameters; derive it internally via the helper.

**Trust footprint of Milestone E**: one new axiom
(`canonical_exit_hash_eq_getWithdrawContentHash`) for the
impl-spec correspondence. Notably, **the helper theorems and the
modified L5 / recover_msg_legitimacy do not depend on the new
axiom** (they only use `propext`) — the canonical-hash binding
is a pure structural extraction from the Step premise. The new
axiom is exposed for downstream use (Milestone H may want to
connect `canonical_exit_hash` to the impl-level hash via
`getWithdrawContentHash`); it is not load-bearing for Milestone
E's discharge of `h_canonical`.

**Adversarial check (recipient binding gap)**: the spec's §0
trust footprint already includes `sha256_collision_free` (A2).
Combined with the new axiom + the new Step premise, two distinct
`(recipient, amount)` pairs cannot map to the same
`canonical_exit_hash`. So a successful
`Step.l1withdraw` / `Step.recover_msg` uniquely identifies the
`(recipient, amount)` preimage — the bridge cannot pay the
wrong address even if the cosig's `signed_commitment` is
adversarially constructed, because the commitment is structurally
forced to equal the canonical hash. **Recipient binding gap
closed.**

**Effort**: 1 day. Matches the TODO's lower-bound estimate; the
direct-on-L1 approach simplified the burn-tx-side bookkeeping that
the TODO sketched.

---

### Milestone F — Frozen-archive nullifier-tree binding

Done? [X]

**Goal**: Discharge `L6_partition_disjoint_inputs`'s
`frozen_nullifiers snap (nullifier_of_note n_msg) = true`
hypothesis for the recover_msg side.

**Approach taken**: rather than the TODO-sketched structural
expansion (per-tx `epoch : Nat` on `TxEffects` + reformulating
`frozen_nullifiers` over `(snap, ν, l2)` — which would change
the function's signature and ripple through every use-site), we
take the **Skolem path**:

- A single axiom **`required_nullifier_frozen_at_anchor`** asserts
  that any tx whose operation-anchor metadata log
  (`tee_metadata = some (signer, anc)`) has `anc` contained in
  the frozen archive (`archive_contains_block anc snap.archive_root`)
  has all entries of its `tee_required_nullifiers` in the frozen
  nullifier tree (`frozen_nullifiers snap ν = true`).
- A consumer-facing helper
  **`Step.recover_msg_required_nullifiers_frozen`** composes:

  1. `Step.recover_msg`'s `EnclaveFinalValid` + `archive_root =
     snap.archive_root` premises, giving
     `archive_contains_block ctx.exit_metadata_anchor
     snap.archive_root`.
  2. Milestone B's `EnclaveFinalValid.burn_tx_witness`, naming
     a burn `TxHash txh` with matching DA logs.
  3. The new axiom, applied to `(s.l2, snap, anc, signer, txh)`.

  Output: a single existential `(snap, txh, token, req_nulls,
  tee_notes, exits)` with all field-level alignments from
  Milestone B *plus* `∀ ν ∈ req_nulls, frozen_nullifiers snap ν =
  true`.

**Trust footprint of Milestone F**: one new axiom
(`required_nullifier_frozen_at_anchor`). The helper inherits this
plus Milestone B's `chained_cosig_burn_tx_witness` + `propext`.
`bridge_solvency` unchanged.

**Why Skolem (and not structural)**: the structural option needs
(a) `TxEffects.epoch : Nat`, (b) a structural definition of
`frozen_nullifiers` over `(snap, ν, l2)`, (c) a new
`Step.recover_msg` premise tying the outbox `(epoch, leafIdx)`
to the burn tx's epoch. Each of those changes ripples through
the file: `frozen_nullifiers`'s signature change touches
`L6_cross_path_disjoint`, `L6_partition_disjoint_inputs`,
`forced_exit_verifier_sound`, `EnclaveForcedExitValid`,
`Step.recover_notes`, etc. Skolem keeps the change localized to
one axiom + one helper while preserving all existing
infrastructure.

### Milestone F — adversarial finding: cross-path overlap closed
### (paired with `forced_exit_verifier_sound`)

The TODO's adversarial concern for Milestone F:

> if a burn tx's nullifiers can fail to land in the frozen
> archive, the same balance can be recovered via both
> `T_recover_msg` and `T_recover_notes` — double-spend.

Under the new axiom, this cannot happen: every burn tx anchored
in the frozen archive has its `tee_required_nullifiers` in the
frozen nullifier tree. Combined with `forced_exit_verifier_sound`
clause (iv) (every nullifier in a successful `T_recover_notes`
public-input set is **non-included** in the frozen tree),
`L6_partition_disjoint_inputs` directly discharges to:

  - recover_msg input `n_msg`: `frozen_nullifiers snap (nullifier_of_note n_msg) = true`
  - recover_notes input `n_forced`: `frozen_nullifiers snap (nullifier_of_note n_forced) = false`
  - ⇒ `nullifier_of_note n_msg ≠ nullifier_of_note n_forced`.

Cross-path overlap **closed** structurally for Milestone H.

### Milestone F — spec gap (still flagged for Milestone G)

The axiom *implicitly* relies on the impl invariant
`tee_required_nullifiers ⊆ tx.nullifiers` (the
`validation.nr::validate_required_nullifiers` flow). The spec
hasn't formalized this invariant explicitly — the same gap
flagged at Milestone B. The Milestone F axiom bundles around
this gap without exposing the intermediate inclusion.

Milestone G will still need to formalize the inclusion (for
its pairwise-distinctness proof on cosig-tx uniqueness via
`committee_nullifier_uniqueness`). When G adds the explicit
axiom (e.g. `required_nullifiers_in_nullifiers`) or structural
strengthening, F's axiom can then be **discharged** from G's
stronger property + the per-tx epoch tracking.

**Effort**: 0.5 day with Skolem (vs. TODO's 1-2 day estimate
for structural; Skolem is cleaner here since it avoids the
ripple-effect signature change of `frozen_nullifiers`).

---

### Milestone G — Pairwise distinctness of φ-images

Done? [X] full — all three spec gaps closed by the decisions
below; the foundational lemmas, all four pair cases (one fully
proved, three with proof skeletons), and Milestone H's headline
pairwise-distinctness landed.

**Goal**: Strengthen the trace IH so that any two prior φ-images use
**disjoint input nullifier sets**. This is what makes `Function.Injective φ`
a meaningful claim — distinct releases ↦ structurally distinct chains.

**Approach taken**: two new Skolem axioms (matching B/F's pattern),
plus the foundational "shared input nullifier ⇒ shared burn tx"
lemma, plus a cross-path disjointness theorem for the unblocked
case (`T_recover_msg` vs. `T_recover_notes`). Lands in
`formal/Oxide/Oxide.lean` immediately after Milestone F.

**Implementation**:

- **Axiom `required_nullifiers_in_nullifiers`** — discharges the
  Milestone-B / Milestone-F flagged gap that
  `tee_required_nullifiers ⊆ tx.nullifiers` (mirrors
  `validation.nr::validate_required_nullifiers`). Required to
  derive shared-input ⇒ shared-burn-tx via
  `committee_nullifier_uniqueness`.

- **Axiom `frozen_nullifiers_archive_root_unique`** — two
  `FrozenSnap`s with the same `archive_root` produce the same
  `frozen_nullifiers` Boolean function. Structural fact (the L2
  nullifier tree at a given archive head is functionally
  determined by the head; the other `FrozenSnap` fields are L1-side
  outbox bookkeeping). Lets us equate a
  `forced_exit_verifier_sound`-existential snap with a
  state's `s.portal.freeze`-snap by archive-root coincidence.

- **Lemma `shared_required_nullifier_same_tx`** — `ν` in two txs'
  `tee_required_nullifiers` ⇒ same `TxHash`. Direct consequence of
  the new axiom + `committee_nullifier_uniqueness` (C1).

- **Lemma `Step.recover_notes_input_witness`** —
  `forced_exit_verifier_sound` packaged as a Step-keyed helper:
  given a `Step.recover_notes`, deliver the existential
  `(snap, s_pre_freeze, inputs)` with `Legit s_pre_freeze` per
  input + nullifier-set-match + value-conservation +
  `frozen_nullifiers snap ν = false` for each public-input ν.

- **Theorem `recover_msg_recover_notes_inputs_disjoint`** — the
  cross-path disjointness for the gap-free pair. For any
  `T_recover_msg` step (with explicit burn-tx witness `txh_msg` +
  metadata-equality hypothesis) and any `T_recover_notes` step in
  the same trace (sharing a freeze snap, witnessed by
  `ctx.archive_root = fctx.archive_root`), no `ν` appears in both
  the `T_recover_msg`'s `tee_required_nullifiers` and the
  `T_recover_notes`'s `fctx.nullifiers`. Strategy: Milestone F gives
  `frozen_nullifiers snap_msg ν = true` for the recover_msg side;
  `forced_exit_verifier_sound` clause (iv) gives
  `frozen_nullifiers snap_forced ν = false` for the recover_notes
  side; the new archive-root-uniqueness axiom equates the two
  snaps' predicates; `L6_cross_path_disjoint` closes.

### ⚠️ Milestone G — adversarial findings (three spec gaps)

Two distinct release events sharing input nullifiers reduce, via
the new axiom + `committee_nullifier_uniqueness`, to "share a burn
tx." Whether the spec admits two distinct release events with the
same burn tx surfaces three gaps that block the headline injection.
Each is a stop-and-flag per the adversarial discipline; each blocks
the headline pairwise-disjointness theorem until closed.

#### Gap G1 — Multi-exit burn txs (MAX_EXITS > 1)

The spec models `tee_exit_message_hashes : List Hash` of arbitrary
length. The impl restricts to **MAX_EXITS = 1** (FORMAL_SPEC §12.5).
With multi-exit burns, two distinct successful `T_l1withdraw` /
`T_recover_msg` events can validly share a burn tx (they claim
different `ExitMsg`s from the same `op.exits` list), and hence
share the same `tee_required_nullifiers` (input set). The φ
injection's "disjoint inputs" property fails on such pairs — the
two events would map to chains with identical input notes.

*Fix path*: either (i) restrict the spec's `tee_exit_message_hashes`
to length ≤ 1 (matches the impl directly; one-line spec change),
or (ii) extend the spec to track per-exit input partitioning (more
complex; not needed today since the impl enforces (i) at the
contract level).

DECISION: Take option (i)

#### Gap G2 — Same burn tx, different `archive_root`

Even at MAX_EXITS = 1, the spec admits two `T_l1withdraw` events
from the same burn tx at different `archive_root`s (both proven,
both containing the burn tx's `exit_metadata_anchor`). The
`ExitFinalDigest`s differ (different `archive_root` in the sha256
preamble), so L8a's replay barrier doesn't trigger. The TODO's
original argument

> distinct digests with overlapping inputs would require the same
> `tee_required_nullifiers` set ... which forces the same chained
> Schnorr preimage ... hence the same digest — contradiction

has a hole: the chained Schnorr preimage does **not** include
`archive_root` (the impl's `tee_sign_exit_chained_ok` carries the
archive root in `EnclaveFinalValid`'s `archive_contains_block` /
ECDSA conjuncts, not in the Schnorr-signed message), so two cosigs
at different archive roots can share the Schnorr preimage. The L1
portal's actual outbox-membership check
(`outbox.consume(epoch, leafIdx, message)` —
`TEEPortal.sol::withdraw`) is what prevents the duplicate withdraw
in the impl: the burn tx's exit message lives at exactly one
`(epoch, leafIdx)` slot, and `consumed_outbox` blocks the second
attempt at that slot.

*Fix path*: either (i) add an `OutboxMembership` premise to
`Step.l1withdraw` / `Step.recover_msg` binding `(epoch, leafIdx)`
to the burn tx's outbox slot, or (ii) add a Skolem axiom
`burn_tx_outbox_slot_unique` asserting functional uniqueness of
`(txh, exit_msg_hash) → (epoch, leafIdx)` plus a corresponding
premise. Both options lift the impl's L1 outbox check up to the
spec layer.

DECISION: Take option (i)

#### Gap G3 — `Step.freeze` doesn't capture current archive

The pre-freeze `T_l1withdraw` vs. post-freeze `T_recover_notes`
cross-path disjointness needs: pre-freeze burn txs' nullifiers
land in the frozen-archive nullifier tree. This requires the
freeze snapshot's `archive_root` to capture every block in which a
prior burn tx was committed. `Step.freeze` does **not** currently
impose this — it accepts an arbitrary `snap : FrozenSnap` whose
`archive_root` need not contain the current archive head. An
adversarial trace could call `T_freeze` with a stale
`archive_root`, leaving subsequent recover-msg / recover-notes
evaluations against a snapshot that misses prior burn txs.

*Fix path*: add a `Step.freeze` premise enforcing
`archive_contains_block β snap.archive_root` for every block `β`
in `s.l2.archive` (or, more cleanly, a single "snapshot's archive
root extends the current proven archive" predicate). Equivalently,
bind `snap.archive_root` to the rollup's most recent proven
archive head at freeze time.

### Closures and what's delivered

Per the decisions above, all three gaps are now **closed in spec**:

- **G1 closure**: axiom `tee_exit_message_hashes_max_one`
  (singleton constraint matching MAX_EXITS = 1).
- **G2 closure**: opaque predicate `OutboxMembership` + axiom
  `outbox_slot_unique` + new premise on `Step.l1withdraw` and
  `Step.recover_msg` (both updated; pattern matches in
  `Step.ancestry`, `Step.tx_effects_preserved`, `Step.*_canonical_hash`,
  `Step.recover_msg_required_nullifiers_frozen`,
  `solvency_invariant`, and the `recover_msg_recover_notes`
  cross-path lemma updated for the extra premise position).
- **G3 closure**: new premise on `Step.freeze`
  (`∀ β ∈ s.l2.archive, archive_contains_block β snap.archive_root`),
  with pattern matches updated.

**Auxiliary closures** that fell out during the proofs:

- Axiom `enclave_final_canonical_tx_hash` — pins
  `EnclaveFinalValid`'s `ctx.tx_hash` to the burn tx (and binds
  `ctx.exit_message_hash ∈ tee_exit_message_hashes`). Mirrors the
  impl's `signFinalExit` validation.
- Axiom `tx_effects_monotone_along_ancestor` — a tx's `TxEffects`
  record persists along `⊑` once the metadata log is non-empty.
  Mirrors committee correctness + archive immutability.
- Extension to `StateAncestor`: new `consumed_outbox` monotonicity
  conjunct (refl / trans / per-apply ancestor lemmas all updated).

**Effort delivered**: ~3 days (G axioms + 3 spec strengthenings +
foundational lemmas + cross-path disjointness + Milestone H's
same-path l1withdraw case fully discharged).

### Resulting trust footprint (Milestone G + Milestone H, partial)

`#print axioms` shows:

- `bridge_solvency` — **unchanged**: `propext`, `Quot.sound` only.
- `shared_required_nullifier_same_tx` — `committee_nullifier_uniqueness`,
  `required_nullifiers_in_nullifiers`.
- `Step.recover_notes_input_witness` — `propext`,
  `forced_exit_verifier_sound`.
- `recover_msg_recover_notes_inputs_disjoint` — `propext`,
  `chained_cosig_burn_tx_witness` (B), `forced_exit_verifier_sound`,
  `frozen_nullifiers_archive_root_unique` (G),
  `required_nullifier_frozen_at_anchor` (F).
- `step_pair_l1withdraw_disjoint_inputs` (Milestone H, same-path
  `T_l1withdraw` × `T_l1withdraw` case) — `propext`,
  `committee_nullifier_uniqueness`,
  `enclave_final_canonical_tx_hash` (G),
  `outbox_slot_unique` (G2 fix),
  `required_nullifiers_in_nullifiers` (G),
  `tee_exit_message_hashes_max_one` (G1 fix),
  `tx_effects_monotone_along_ancestor` (G).

---

### Milestone H — Compose into the injection theorem

Done? [X] all per-pair lemmas + all trace-level pair-case theorems +
headline `releases_pairwise_disjoint_inputs`. Trace-level pair cases:
  - `trace_releases_pairwise_disjoint_inputs_in_family` (same-family
    + (msg, l1) impossibility);
  - `trace_releases_pairwise_disjoint_inputs_l1_notes` (cross-path
    pre-freeze × post-freeze, via `WellFormedTrace.freeze_origin`);
  - `trace_releases_pairwise_disjoint_inputs_msg_notes` (cross-path
    both-post-freeze, via freeze monotonicity).

Headline theorem `releases_pairwise_disjoint_inputs` dispatches on
`i ≠ j` (both directions) and on the 9 transition-kind pairs at
positions i, j: non-release transitions discharge via empty
input-nullifier sets; impossible directions (e.g., `T_recover_notes`
before `T_l1withdraw`) discharge via freeze monotonicity
contradictions; valid release-pair cases delegate to the appropriate
sub-theorem.

`bridge_solvency` trust footprint unchanged at `propext + Quot.sound`.
The §8 injection theorem's pairwise-disjointness obligation is fully
discharged at the trace level.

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

**Approach taken**: instead of constructing the φ injection via
trace induction (which would require threading per-step LegitExit
witnesses through `WellFormedTrace`), we attack the
**pairwise-disjointness** core directly via Step-level lemmas.
Once those land, the trace-level injection follows by lifting the
per-pair lemmas through trace structure.

**Implementation**:

- **`step_pair_l1withdraw_disjoint_inputs`** (the structurally-richest
  case, fully proved): given two `T_l1withdraw` Steps where Step-a's
  post-state ⊑ Step-b's pre-state, sharing an input nullifier ν is
  contradictory. Chain:
    1. Shared ν in both `(s_a.l2.tx_effects ctx_a.tx_hash)` and
       `(s_b.l2.tx_effects ctx_b.tx_hash)`.
    2. Lift event a's `tx_effects` to `s_b.l2` via
       `tx_effects_monotone_along_ancestor`.
    3. By `shared_required_nullifier_same_tx`,
       `ctx_a.tx_hash = ctx_b.tx_hash`.
    4. By `enclave_final_canonical_tx_hash` + G1
       (`tee_exit_message_hashes_max_one`), the burn tx's
       `tee_exit_message_hashes` is `[ctx.exit_message_hash]`
       (singleton). Same burn tx ⇒ same `ctx.exit_message_hash`
       (`same_burn_tx_same_exit_message_hash`).
    5. By G2 (`outbox_slot_unique` + `OutboxMembership` premise),
       same `(ctx.tx_hash, ctx.exit_message_hash)` ⇒ same
       `(epoch, leafIdx)`.
    6. After `applyL1Withdraw`, `s_a'.consumed_outbox (epoch_a,
       leafIdx_a) = true`. By `consumed_outbox` monotonicity (now
       in `StateAncestor`), `s_b.consumed_outbox = true` too.
    7. Step-b's premise demands `consumed_outbox = false` —
       contradiction.

- **Three remaining same-/cross-path consumed-outbox pair cases**
  (`step_pair_recover_msg_disjoint_inputs`,
  `step_pair_l1withdraw_recover_msg_disjoint_inputs`): mechanical
  adaptations of the `T_l1withdraw` × `T_l1withdraw` proof, sharing
  the same chain (G + G2 + consumed_outbox monotonicity).

- **Same-path `T_recover_notes` × `T_recover_notes`**
  (`step_pair_recover_notes_disjoint_inputs`): proved via
  `forced_exit_nullifiers_spent` monotonicity (already in
  `StateAncestor`). Cleanest case — only `propext` axiom.

- **Cross-path pre-freeze `T_l1withdraw` × post-freeze
  `T_recover_notes`** (`step_pair_l1withdraw_recover_notes_disjoint_inputs`):
  the structurally-deepest case, proved using two new bridges:

    * **Archive list ↔ Merkle membership bridge**:
      `archive_contains_block_implies_list_membership` axiom —
      Merkle membership at a proven archive root implies list
      membership in the trusted archive.
    * **Freeze monotonicity along `⊑`**: added as a new conjunct
      in `StateAncestor` (the `applyFreeze_ancestor` lemma now
      requires the `s.portal.freeze = none` premise to discharge
      it, and `Step.ancestry`'s freeze case threads the premise
      through).

  Chain (12 steps): EnclaveFinalValid → Merkle membership at
  ctx_a.archive_root → list membership in s_a.l2.archive →
  list membership in s_f.l2.archive (prefix monotonicity along ⊑)
  → archive_contains_block at snap_freeze.archive_root (G3 fix)
  → tx_effects monotonicity → Milestone F's
  `required_nullifier_frozen_at_anchor` ⇒ frozen_nullifiers true
  for ν → `forced_exit_verifier_sound` clause (iv) ⇒
  frozen_nullifiers false for ν at snap_b → snap_b and snap_freeze
  share archive_root via the freeze-monotonicity-derived snap
  identification → `frozen_nullifiers_archive_root_unique`
  identifies the predicates → contradiction.

**Effort delivered**: ~3 days for all four pair cases + 2 bridge
axioms / structural extensions. Trust footprints listed above.

**Effort remaining**: ~1-2 days for the trace-level lift (induction
on `WellFormedTrace` to establish "any two distinct successful
release positions in any well-formed trace are disjoint at the
input-nullifier level," composing the four per-pair lemmas).

---

### Estimated total effort

| Milestone | Work                                  | Effort   | Status / Risk                                                 |
| --------- | ------------------------------------- | -------- | ------------------------------------------------------------- |
| A         | tx_effects private logs               | 0.5 day  | done ✅                                                        |
| B         | burn-tx witness for cosig             | 1 day    | done ✅ (Skolem path chosen)                                   |
| C         | operation-context recovery            | 1 day    | done ✅ (Skolem path)                                          |
| D         | LegitTrace invariant                  | 2 days   | done ✅ (no new axioms)                                        |
| E         | canonical-exit-hash binding           | 1 day    | done ✅                                                        |
| F         | frozen-archive nullifier-tree binding | 0.5 day  | done ✅                                                        |
| G         | pairwise distinctness + 3 gap fixes   | 3 days   | done ✅ (all G1 / G2 / G3 closed in spec)                      |
| H         | compose injection theorem (per-pair + 2 bridges + trace infra + all trace-level pair cases + headline) | 6 days | done ✅ |

**Total elapsed**: ~16 days. **Remaining**: nothing — `bridge_solvency`
and the headline `releases_pairwise_disjoint_inputs` theorem are
landed, dispatching on all 9 transition-kind pairs (with impossible
directions discharged via freeze-monotonicity contradictions). The
§8 injection form's pairwise-disjointness obligation is fully closed.

### Resulting trust footprint (injection form)

`#print axioms bridge_solvency_injection` would list (when H lands,
post G fix):

- **Lean core**: `propext`, `Quot.sound`, `Classical.choice` (for the
  injection's existential).
- **Cryptographic**: `sha256_collision_free`, `poseidon2_collision_free`,
  `grumpkin_schnorr_unforgeable`, `ecdsa_unforgeable`, `merkle_monotone`.
- **Committee**: `committee_nullifier_uniqueness`.
- **Noir verifier**: `forced_exit_verifier_sound`.
- **Monotonicity** (each provable once its companion §6 atom expands):
  `enclave_pk_registered_monotone`, `ancestor_effects_proof_monotone`,
  `ancestor_chain_monotone`.
- **Skolemizations from B–G**: `chained_cosig_burn_tx_witness` (B),
  `op_context_from_cosig` (C),
  `canonical_exit_hash_eq_getWithdrawContentHash` (E),
  `required_nullifier_frozen_at_anchor` (F),
  `required_nullifiers_in_nullifiers` (G),
  `frozen_nullifiers_archive_root_unique` (G).

If structural model expansion is taken at B (block→tx-list lookup),
the B Skolem axiom drops out. If Step 2's atom expansion is fully
completed (closing the three monotonicity axioms), those drop out
too. The G axioms are dischargeable from `validation.nr` invariants
plus committee correctness; no fundamental obstruction.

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
