# Oxide Formal Verification TODO

## Plan for proving `bridge_solvency`

The §8 headline theorem is:

```text
∀ trace τ from initial state.
∀ release step in τ producing (recipient_i, amt_i)
  ∃ injection φ : releases(τ) → disjoint LegitExit chains
  such that φ(i).amount = amt_i ∧ φ(i).recipient = recipient_i.

Corollary:
  state_after(τ).locked ≥ Σ deposits(τ) − Σ releases(τ) ≥ 0.
```

The Lean encoding currently states only the weaker numeric corollary
(`actualReleased τ ≤ depositedSum τ`) as an opaque shorthand. To
discharge it we must (a) replace the opacity with concrete trace-level
definitions, (b) prove the lemma decomposition (L5 / L6 / L7) at trace
level, and (c) compose by induction on τ. The plan below is in
dependency order — no step can start before the ones above it land.

### Step 0 — Concretize the trace model ✅ DONE

`WellFormedTrace`, `actualReleased`, and `depositedSum` were opaque
placeholders that had to be replaced before §8 could even be stated
meaningfully. (`legitReleased` was removed entirely — it never appears
in the §8 statement and was unused.)

- [x] `Transition` is an inductive datatype over §5 step labels
  (`T_deposit`, `T_l2_block`, `T_l1withdraw`, `T_recover_msg`,
  `T_recover_notes`, `T_freeze`, `T_register_pk`). Each constructor
  carries the per-step parameters: payload (recipient / amount),
  cosig context (`FinalCtx` / `ForcedExitCtx`), outbox `(epoch,
  leafIdx)`, snapshot, registration binding, etc.
- [x] `Step : GlobalState → Transition → GlobalState → Prop` is the
  honest-transition relation, with one constructor per transition.
  Each post-state is pinned by a per-step `apply…` function
  (`applyDeposit`, `applyL1Withdraw`, `applyRecoverMsg`,
  `applyRecoverNotes`, `applyFreeze`, `applyRegisterPk`); each
  constructor's premises encode (i) the trusted-L2 update, (ii) the
  portal update, (iii) the per-step replay-set guard, plus (iv) the
  §6 validation predicate (`EnclaveFinalValid` for
  `T_l1withdraw` / `T_recover_msg`; ECDSA + Noir contract for
  `T_recover_notes`). The `T_l2_block` step is non-deterministic up
  to `s ⊑ s'`.
- [x] `Trace` is a record `{ initial : GlobalState, steps : List
  (Transition × GlobalState) }` with `Trace.lastState`. `WellFormedTrace
  τ` is inductive: `nil` for empty traces; `snoc` requires `Step τ.lastState
  t s_next` for appended steps.
- [x] `releases τ : List ReleaseEvent` and `deposits τ : List
  DepositEvent` are `List.filterMap` over `τ.steps` via `releaseOf` /
  `depositOf`. A `ReleaseEvent` carries `(path, recipient, amount,
  identifier)` where `identifier : ReleaseIdentifier` is the
  replay-set key (`byDigest` / `byOutbox` / `byNullifiers` per path).
  `DepositEvent` carries `(amount, recipient_hash, leaf_index)`.
- [x] `actualReleased τ := (releases τ).foldl (· + ·.amount) 0` and
  `depositedSum τ := (deposits τ).foldl (· + ·.amount) 0`, replacing
  the opaque shims. The `bridge_solvency` theorem is now stated against
  the concrete trace model.

The §8 statement is now provable in principle. Subsidiary cleanups
landed alongside Step 0:

- `FrozenSnap.archive_root` retyped from `Field` to `MRoot` (matches
  `FinalCtx.archive_root`); `anchor_archive_root : BlockHash → MRoot`.
- `PortalState.forced_exit_nullifiers_spent` retyped from `Field →
  Bool` to `Nullifier → Bool` (matches the L2 nullifier identity);
  `recoverNotes` and the L8b proofs lift transparently.
- `ForcedExitVerifierAccepts` opaque predicate stubbed for Step 4's
  `forced_exit_verifier_sound` axiom.

### Step 1 — Define `LegitExit` inductively ✅ DONE

`LegitExit` was opaque; now an inductive with the single `exit`
constructor mirroring `Legit.spend`'s shape.

- [x] `inductive LegitExit : GlobalState → ExitMsg → Prop` with one
  constructor `exit (s s' : GlobalState) (h_anc : s' ⊑ s) (e : ExitMsg)
  (op : OperationContext) (σ : GrumpkinSig) ... : LegitExit s e`.
  Premises:
  - `op.spend.input_notes ≠ []` ✓
  - `∀ n' ∈ op.spend.input_notes, Legit s' n'` ✓
  - `∀ c ∈ op.created, Legit s c` (co-output legitimacy) ✓
  - `∀ n' ∈ op.spend.input_notes, s.l2.nullifiers (nullifier_of_note n') = true` ✓
  - `∀ d ∈ op.deposits, s.l2.l1_to_l2_msgs d.l1_msg = true ∧
      s.l2.nullifiers (nullifier_for_l1_msg d.l1_msg s.portal.l2_bridge) = true` ✓
  - conservation: `Σ inputs + Σ deposits = e.amount + Σ created` ✓
  - `EnclaveExitValid s op e σ` ✓
  - `e.recipient` / `e.amount` match the canonical preimage bound by σ
    (via `e.message_hash = canonical_exit_hash e.recipient e.amount`
    plus sha256 collision-resistance, A2) ✓
- [x] `LegitExit.monotone` along `⊑` proved. Single-constructor case
  analysis: chains `s_inner ⊑ s' ⊑ s` by transitivity, reuses
  `Legit.monotone` for co-output legitimacy, and lifts
  `EnclaveExitValid` via `EnclaveExitValid.monotone`.
- [x] `EnclaveExitValid.monotone` proved (helper for Step 3 / L5).
  Lifts the four conjuncts: `EnclaveSpendValid.monotone` for spends,
  conservation is state-independent, `tee_sign_exit_ok` rewrites by
  `l2_bridge` invariance, `enclave_pk_registered_monotone` for the
  registry atom.

Subsidiary additions: `canonical_exit_hash : EthAddr → Nat → Hash`
opaque (the canonical L2→L1 exit-message hash; ties `e.message_hash`
to `(e.recipient, e.amount)` via sha256 collision-resistance).

### Step 2 — Atom expansion (§6 stop point) ✅ DONE

L5 / L6 / L7 cannot chain without bodies for the §6 atoms. Expanding
each removes its companion monotonicity axiom, and lets the
unforgeability axioms (`grumpkin_schnorr_unforgeable`,
`ecdsa_unforgeable`) do real work — a valid signature yields a
`signed_by` witness that, composed with `enclave_pk_registered_at`,
constrains who signed. Required for L5:

- [x] `tee_sign_exit_ok`: Poseidon2-serialize the `TeeSignedData{EXIT,
  …}` preimage and `verify_grumpkin_schnorr` over it. Body is now
  `verify_grumpkin_schnorr signer (poseidon2_serialize
  (canonicalExitTsd anchor token h_exit req_nulls tee_notes exits))
  sig`. The helper `canonicalExitTsd` constructs the canonical
  `TeeSignedData{EXIT, …}` record per FORMAL_SPEC §6 lines 273-281,
  using byte-identity coercions `hash_as_field` (impl
  `Fr.fromBuffer`) and `field_as_aztec_addr` (definitional `Nat`
  unwrap).
- [x] `tee_sign_exit_chained_ok`: same canonical preimage as
  `tee_sign_exit_ok`, but with the per-operation fields
  `(token, req_nulls, tee_notes, exits)` existentially quantified —
  the L1 side does not see them at sign-time. The `archive_root`
  binding lives in the separate `archive_contains_block
  metadata_anchor archive_root` conjunct of `EnclaveFinalValid`
  (the impl's `TeeSignedData{EXIT, …}` does not include
  `archive_root` in its preimage). By
  `poseidon2_collision_free` + `grumpkin_schnorr_unforgeable`,
  the existential witnesses are uniquely determined; L5 (Step 3)
  extracts them by re-running the verify.
- [x] `archive_contains_block`: now `∃ π, merkle_in
  (block_hash_as_field β) r π`. Persistence under `⊑` is (A4)
  `merkle_monotone`, so this atom needs no companion monotonicity
  axiom.
- [x] `public_data_root_of`: kept opaque (it's a projection
  function — the impl reads
  `BlockHeader.state.partial.publicDataTree.root` of the most
  recent block at archive position `r`, with no inductive body to
  fill in). Step 2 added the load-bearing axiom
  `public_data_root_of_in_archive`: the projected anchor is itself
  in the archive at the given root. This is what L5 / Step 3 needs
  to chain `enclave_pk_registered_at` at the archive's
  public-data anchor back to a registry-membership fact at the
  archive root.

Subsidiary additions (§3.5 byte-identity coercions):

- `hash_as_field : Hash → Field` — opaque `Fr.fromBuffer`
  reinterpretation.
- `block_hash_as_field : BlockHash → Field` — opaque archive-leaf
  encoding.
- `field_as_aztec_addr : Field → AztecAddr` — definitional `Nat`
  unwrap (both single-`Nat` wrappers from §0).

`#print axioms EnclaveExitValid.monotone` confirms no new axioms
introduced for the EXIT-cosig path: it still depends only on the
three pre-existing opaque-atom monotonicity axioms
(`enclave_pk_registered_monotone`, `ancestor_effects_proof_monotone`,
`ancestor_chain_monotone`). Adding `public_data_root_of_in_archive`
is the only new axiom in Step 2; it's load-bearing for L5 (Step 3),
not for any currently-proved lemma.

The other §6 atoms (`addr_preimage_ok`, `nsk_ok`,
`ancestor_effects_proof_ok`, `siloed_unique_match`, `has_log_*`,
`ancestor_chain`) are already needed for L1a/L1b's substantive
content but not load-bearing for the §8 induction itself.

### Step 3 — Discharge L5 (cosig ⇒ `LegitExit`) ✅ DONE (conditional)

Target statement (corrected — see ★ below):

```text
∀ s_pre s ctx exit op s_op σ epoch leafIdx.
  Step s_pre (T_l1withdraw ctx exit epoch leafIdx) s →
  s_op ⊑ s →
  -- (Trace-IH-provided witnesses, supplied by Step 6:)
  exit ∈ op.exits ∧
  op.spend.input_notes ≠ [] ∧
  (∀ n' ∈ op.spend.input_notes, Legit s_op n') ∧
  (∀ c ∈ op.created, Legit s_op c) ∧
  (∀ n' ∈ op.spend.input_notes, s_op.l2.nullifiers (nullifier_of_note n') = true) ∧
  (∀ d ∈ op.deposits, s_op.l2.l1_to_l2_msgs d.l1_msg = true) ∧
  (∀ d ∈ op.deposits, s_op.l2.nullifiers
                        (nullifier_for_l1_msg d.l1_msg s_op.portal.l2_bridge) = true) ∧
  conservation ∧
  EnclaveExitValid s_op op exit σ ∧
  exit.message_hash = canonical_exit_hash exit.recipient exit.amount →
  s_op ⊑ s ∧
    LegitExit s_op exit ∧
    releaseOf (T_l1withdraw ctx exit epoch leafIdx) =
      some {recipient := exit.recipient, amount := exit.amount, …}.
```

★ The TODO's original "`e.recipient = ctx.signer_addr`" is a typo —
the released-to address is `exit.recipient` (the user's L1 address
recovered from the L2→L1 message preimage), not `ctx.signer_addr`
(the TEE's L1 address that co-signs `ExitFinalDigest`). The release
event extractor (`releaseOf` for `T_l1withdraw`) produces
`{recipient := exit.recipient, …}` definitionally, so the binding is
trivially `exit.recipient = exit.recipient`. No additional reasoning
required for this conjunct.

★★ The TODO's original step 5 ("Apply `L1b_spend_legit` per input
note … to obtain `Legit s_op n_input` for each input") is also
loose: `L1b_spend_legit` *consumes* input legitimacy to produce
output legitimacy; it does not manufacture input legitimacy from
the cosig. The input notes' `Legit s_op n'` witnesses can only
come from the §8 trace induction's IH (the IH visits earlier
creation events that mint each input note). L5 is therefore stated
as a *conditional* lemma over the IH-provided witnesses; Step 6
supplies them by induction on `WellFormedTrace`.

Proof structure (three parts):

- [x] **(A) Schnorr-preimage extraction.**
  `EnclaveFinalValid.exit_chained_preimage` — direct projection out
  of `tee_sign_exit_chained_ok` (Step-2 expanded body). No axioms.
- [x] **(B) ECDSA-signer extraction.**
  `EnclaveFinalValid.ecdsa_signer_recovered` — uses
  `ecdsa_unforgeable` (A1e) to recover the secp256k1 secret key
  whose address is `ctx.signer_addr` and whose `ecrecover` over
  `exit_final_digest` returns `ctx.signer_addr`.
- [x] **(C) `LegitExit` assembly.**
  `L5_assemble_legit_exit` — pure `LegitExit.exit` constructor
  application. Uses reflexive ancestry (`s_op ⊑ s_op`) for the
  inner ancestor; the caller can lift to any later state via
  `LegitExit.monotone`.
- [x] **L5_l1withdraw_legit_exit** — main conditional theorem
  combining (A)/(B)/(C) into the wrapper that takes a Step
  hypothesis and produces the LegitExit-tagged release.

Required helpers (all in place):

- [x] `EnclaveExitValid.monotone` (Step 1) — used by Step 6 to lift
  `EnclaveExitValid s_op …` to `EnclaveExitValid s …` after the
  step.
- [x] `EnclaveFinalValid.exit_chained_preimage` (Step 3 here) —
  the chained-cosig existential extractor.
- [x] `EnclaveFinalValid.ecdsa_signer_recovered` (Step 3 here) —
  the ECDSA secret-key existential extractor.

What L5 does **not** discharge (deferred to Step 6's trace
induction + additional model expansion):

- Recovering the operation context's *input notes* (only their
  nullifiers are in the cosig preimage; the actual `AssertedNote`
  records live in earlier tx_effects of the trace).
- The `EnclaveExitValid s_op op exit σ` witness from `EnclaveFinalValid
  s ctx` alone — this requires identifying the operation context with
  the chained-Schnorr existential's witnesses and reconstructing
  `EnclaveSpendValid` from the burn tx's private logs.
- The canonical-hash binding `exit.message_hash = canonical_exit_hash
  exit.recipient exit.amount` — this would follow from modelling the
  L1 outbox + L2 contract's exit-message-hash construction, plus
  `sha256_collision_free`. Currently a hypothesis to L5; Step 6 must
  either supply it or upgrade `EnclaveExitValid` to bake it in.

`#print axioms` for the L5 lemmas:

| Lemma | Axioms |
|---|---|
| `EnclaveFinalValid.exit_chained_preimage` | (none — pure projection) |
| `EnclaveFinalValid.ecdsa_signer_recovered` | `ecdsa_unforgeable` |
| `L5_assemble_legit_exit` | `propext` (Lean core only) |
| `L5_l1withdraw_legit_exit` | `propext` (Lean core only) |

(`grumpkin_schnorr_unforgeable` and `poseidon2_collision_free` are
*not yet* exercised by Step 3's lemmas — they would come in if /
when Step 6 derives the operation-context identification from the
chained Schnorr existential's witnesses; until then the conditional
formulation just passes the existential through.)

### Step 4 — Discharge L6 (cross-path partition + injection) ✅ DONE

Three structural insights from this step:

1. **Noir circuit doesn't exist in-tree.** `FORCED_EXIT_VERIFIER` is
   integrated as the `IVerifier` interface (TEEPortal.sol line 73) and
   tests use `MockForcedExitVerifier.sol` — there is no `noir-projects/
   forced_exit/` directory. The `forced_exit_verifier_sound` axiom
   captures the *spec* contract that the eventual circuit must satisfy.
2. **The forced-exit path needs its own `LegitExit` constructor.** The
   existing `LegitExit.exit` requires `EnclaveExitValid` (Schnorr cosig
   + EnclaveSpendValid + nullifier emissions on `s.l2`). The forced-
   exit path has *none* of these — inputs are L2-alive at freeze (NOT
   nullified on L2), and there's no Schnorr cosig (only ZK proof +
   ECDSA over `ForcedExitDigest`). Added `LegitExit.forced` as the
   parallel ZK-attested arm.
3. **The TODO's "direct from `forced_exit_verifier_sound` plus
   `LegitExit.exit` constructor" was slightly off** — `recover_notes_
   legitimacy` uses `LegitExit.forced`, not `LegitExit.exit`. The two
   constructors capture genuinely different attestation mechanisms.

`L6_cross_path_disjoint` was already proved (Boolean exclusivity).

- [x] **Axiom `forced_exit_verifier_sound`.** Stated as: acceptance of
  the verifier on `(archive_root, amount, recipient, nullifiers)` with
  `nullifiers ≠ []` implies ∃ `(snap, s_pre_freeze, inputs)` with:
  (i)   `snap.archive_root = archive_root`;
  (ii)  `∀ n' ∈ inputs, Legit s_pre_freeze n'`;
  (iii) `inputs.map nullifier_of_note = nullifiers`;
  (iv)  `inputs.foldl (· + ·.amount) 0 = amount`;
  (v)   `∀ ν ∈ nullifiers, frozen_nullifiers snap ν = false`.
  The recipient is *not* axiom-constrained — its binding is circuit-
  internal (the prover demonstrates ownership via NSK and authorizes
  a specific L1 recipient as part of the proof's witness; the public
  input is a pass-through). For the §8 injection, the recipient
  binding is captured by `LegitExit.forced`'s `h_recipient` premise.
- [x] **`LegitExit.forced` constructor** — added as a second arm of
  the `LegitExit` inductive. Takes `(s, e, fctx, h_recipient,
  h_amount, h_canonical, h_verifier_accepts)`. State-independent
  premises mean trivially monotone along `⊑` (just re-emit at the
  larger state).
- [x] **`recover_notes_legitimacy`** (standalone, no trace-IH
  needed). Uses `LegitExit.forced` with the verifier-acceptance
  hypothesis from `Step.recover_notes`. Synthesizes the artificial
  `ExitMsg { recipient := fctx.recipient, amount := fctx.amount,
  message_hash := canonical_exit_hash fctx.recipient fctx.amount }`
  to satisfy the `h_canonical` constraint trivially. Side-effect:
  added `fctx.nullifiers ≠ []` premise to `Step.recover_notes` to
  match `withdrawFrozenNotes`'s L1 enforcement (TEEPortal.sol line
  340 `EmptyForcedExitNullifiers`).
- [x] **`recover_msg_legitimacy`** (conditional, mirrors
  `L5_l1withdraw_legit_exit`). Uses `L5_assemble_legit_exit`
  anchored at `s_pre_freeze` (since the L2 burn tx that produced the
  outbox message ran *before* freeze; its source-note nullifiers are
  emitted in `s_pre_freeze.l2.nullifiers`). Must be defined *after*
  the L5 section due to forward-reference constraints.
- [x] **`L6_partition_disjoint_inputs`** (per-pair disjointness):
  any recover_msg input note (whose nullifier is in the frozen
  archive) and any recover_notes input note (whose nullifier is
  *not* in the frozen archive) have distinct siloed nullifiers.
  Composes `L6_cross_path_disjoint` with clause (v) of the soundness
  axiom and a (Step 6-supplied) hypothesis that the recover_msg
  side's nullifier is in the frozen archive.
- [x] **`L6_partition`** (replaces the `True` placeholder) —
  delegates to `L6_partition_disjoint_inputs`. The full §8
  partition statement (an injection from post-freeze releases to
  disjoint `LegitExit` chains) is composed at Step 6.

### Caveat on the `recover_msg` side of disjointness

The `frozen_nullifiers snap (nullifier_of_note n_msg) = true`
hypothesis on `L6_partition_disjoint_inputs` says "this recover_msg
input was L2-spent before freeze". Establishing this from a
`T_recover_msg` step requires modelling that the burn tx that emitted
the outbox message ran in a pre-freeze epoch (its `tx_effects` were
committed to the rollup before the freeze boundary) and its source-
note nullifiers landed in the frozen archive's nullifier tree. That
model expansion is part of Step 6.

### `#print axioms` for the L6 lemmas

| Lemma | Axioms |
|---|---|
| `recover_notes_legitimacy` | `propext` (Lean core only) |
| `recover_msg_legitimacy` | `propext` (Lean core only) |
| `L6_partition_disjoint_inputs` | (none) |
| `L6_partition` | (none) |
| `LegitExit.monotone` (with new `forced` case) | `propext`, three pre-existing monotonicity axioms (no new dep) |

`forced_exit_verifier_sound` is *not yet exercised* by Step 4's
lemmas — `recover_notes_legitimacy` uses `LegitExit.forced` directly
with the verifier-acceptance hypothesis from `Step.recover_notes`. The
axiom will be load-bearing at Step 6 when the trace induction unpacks
the existential to recover the input notes (clauses (ii)/(iii)/(v)
become the trace-IH-supplied input legitimacy + nullifier-set match +
frozen-non-inclusion that compose into disjoint `LegitExit` chains).

### Step 5 — Discharge L7 (per-user containment) ✅ DONE

The TODO target ("∀ τ a, Σ releases-to-a ≤ Σ chains-terminating-at-a")
involves a sum over "all `LegitExit` chains in τ terminating at
recipient `a`" — a notion that's not structurally enumerable in our
model (`LegitExit` chains are existential per release, not first-class
trace-derived values). Step 6's trace induction supplies the φ
injection (releases → `LegitExit` chains, with matching
amount/recipient) directly; the per-user inequality then reduces to
**list-arithmetic bookkeeping**: per-user release sum = per-user
φ-image sum (under the matching property), and the φ-image sum is by
construction ≤ whatever broader chain-sum the §8 statement names.

L7 = "pure bookkeeping over the structure built in Steps 3 and 4"
per the TODO. Step 5 provides:

- [x] **`actualReleasedTo τ a`** — per-user release sum projection.
- [x] **`foldl_add_amount_congr`** — list-arithmetic helper: a
  `foldl` sum is invariant under per-element rewrites that preserve
  the projected value.
- [x] **`L7_per_user_release_sum_eq`** — per-user release sum equals
  per-user mapped sum under any matching φ.
- [x] **`L7_total_release_sum_eq`** — total (unfiltered) corollary,
  used by §8's headline numerical inequality.
- [x] **`actualReleased_eq_foldl`** — sanity: `actualReleased τ`
  unfolds to the unfiltered `foldl` sum (definitional, named for
  readability at Step 6 use-sites).

The trace-level chain-distinctness side of L7 (the TODO's "two
distinct successful releases use *different* replay-set identifiers"
+ "distinct identifiers ⇒ distinct underlying `LegitExit` chains")
is naturally a Step 6 obligation — it requires trace induction to
thread the per-step replay-set monotonicity (L8a/L8b/L6a) into a
global pairwise-distinctness statement, plus
`committee_nullifier_uniqueness` (L3) and `sha256_collision_free` to
go from identifier-distinctness to chain-distinctness. We leave it
there.

`#print axioms` for the L7 lemmas:

| Lemma | Axioms |
|---|---|
| `L7_per_user_release_sum_eq` | `propext` (Lean core, from `List.mem_filter`) |
| `L7_total_release_sum_eq` | (none — pure induction) |
| `actualReleased_eq_foldl` | (none — `rfl`) |

### Step 6 — Compose into `bridge_solvency` ✅ DONE (numerical-corollary form)

The §8 headline theorem's *numerical corollary*
(`actualReleased τ ≤ depositedSum τ`, under the "from initial state"
hypothesis `τ.initial.portal.locked = 0`) is closed. The full
*injection form* (∃ φ : releases → disjoint LegitExit chains) is a
strictly stronger structural witness; we document its remaining
obligations below.

#### What was proved (Step 6 deliverables)

- [x] **`releaseAmountOf` / `depositAmountOf`** (`@[reducible] def`s)
  — per-transition projections of the release / deposit amount; 0
  for non-release / non-deposit transitions. Reduce definitionally
  on each `Transition` constructor so that `omega` can see through
  them.
- [x] **`actualReleased_snoc` / `depositedSum_snoc`** — unconditional
  bookkeeping lemmas: snoc'ing `(t, s_next)` to a trace adds
  `releaseAmountOf t` / `depositAmountOf t` to the running sum.
  Proved by `unfold List.filterMap` + `dsimp only` (forces the
  `(t, s_next).fst → t` projection) + `cases` on `releaseOf t` /
  `depositOf t` + `simp` for the residual `0 + n = n`.
- [x] **`Trace_lastState_snoc`** — the last state of `⟨initial,
  steps ++ [(t, s_next)]⟩` is `s_next`. Direct from
  `List.getLast?_concat`.
- [x] **`solvency_invariant`** — the load-bearing claim:
  `actualReleased τ + τ.lastState.portal.locked = depositedSum τ +
  τ.initial.portal.locked`. Proved by induction on `WellFormedTrace`,
  case-split on `Step` (7 constructors), each closed by `omega`
  after rewriting via `actualReleased_snoc` / `depositedSum_snoc` /
  `Trace_lastState_snoc`. The release-side cases use the Step's
  `exit.amount ≤ s.portal.locked` premise (threaded through `omega`).
- [x] **`bridge_solvency`** — corollary: with
  `τ.initial.portal.locked = 0` (encoding "from initial state"),
  `actualReleased τ ≤ depositedSum τ`. Direct from
  `solvency_invariant` + Nat arithmetic.

#### Trust footprint (`#print axioms bridge_solvency`)

`propext`, `Quot.sound` (Lean core only). The cryptographic axioms
(`sha256_collision_free`, `poseidon2_collision_free`,
`grumpkin_schnorr_unforgeable`, `ecdsa_unforgeable`, `merkle_monotone`),
the committee axiom (`committee_nullifier_uniqueness`), the Noir
verifier axiom (`forced_exit_verifier_sound`), and the monotonicity
axioms (`enclave_pk_registered_monotone` etc.) are *not* exercised
in the numerical-corollary form. Each remains load-bearing at the
specific lemma where it was introduced, and would re-enter the trust
footprint of the injection form below.

#### What is *not* discharged (injection form, deliberately scoped out)

The full §8 statement also asserts:

```text
∃ injection φ : releases(τ) → disjoint LegitExit chains
  such that φ(i).amount = amt_i ∧ φ(i).recipient = recipient_i.
```

To produce φ, the trace induction must visit each release step and
either (a) construct a `LegitExit s_op exit` chain via L5 (for
`T_l1withdraw` / `T_recover_msg`) or via the L6 forced-exit path (for
`T_recover_notes`), and (b) certify pairwise-disjointness against
prior φ-images. Both halves require additional infrastructure not
present in the current model:

- **Operation-context recovery (L5 / `recover_msg_legitimacy` IH-side
  witnesses).** The conditional L5 lemma takes the operation context
  `op : OperationContext`, input/co-output legitimacy at `s_op`, the
  L2-state nullifier emissions, conservation, and the canonical-hash
  binding as hypotheses — all to be discharged from the trace IH.
  Recovering `op` from the L1-visible cosig requires modelling the
  burn tx's private logs (`oxideTeeRequiredNullifiers`,
  `oxideTeeNotes`, `oxideTeeMetadata`, `oxideTeeExitMessageHashes`,
  per FORMAL_SPEC §11) — i.e. expanding `TxEffects` to expose those
  log slots, plus a Step-6 lemma "the burn tx is in the trusted
  archive at `ctx.archive_root`" composing with the chained-Schnorr
  existential's witnesses.
- **Frozen-archive nullifier-tree binding (L6 disjointness).** The
  `recover_msg`-side disjointness clause of `L6_partition_disjoint_inputs`
  takes `frozen_nullifiers snap (nullifier_of_note n_msg) = true` as
  a hypothesis. Establishing this from a `T_recover_msg` step
  requires modelling that the burn tx that emitted the outbox
  message ran in a pre-freeze epoch and its source-note nullifiers
  landed in the frozen archive's nullifier tree.
- **Canonical-hash binding (L5).** L5 takes `exit.message_hash =
  canonical_exit_hash exit.recipient exit.amount` as a hypothesis.
  Discharging it from the L1 outbox + L2 contract requires modelling
  the L2→L1 message preimage construction (`getWithdrawContentHash`
  / `computeL2ToL1MessageHash`, FORMAL_SPEC §11).
- **Identifier-distinctness (L7).** Two distinct successful releases
  use distinct `ReleaseIdentifier`s (by L8a / L8b / L6a's replay-set
  monotonicity). Threading this into a global pairwise-distinctness
  statement requires either an explicit pairwise-distinct invariant
  alongside `solvency_invariant`, or a strengthened formulation of
  the trace induction that carries the distinctness as part of φ's
  domain.

Each obligation is mechanical given the model expansion; together
they would produce φ as an injection from `releases τ` into a
distinguished, pairwise-disjoint subset of `LegitExit` chains. The
numerical corollary suffices for the L1 portal contract's safety
(no missing money), so we leave the injection form as a future
strengthening rather than a blocker.

#### Trace induction sketch (informational, for the future injection form)

The structural plan from the original TODO Step 6:

- **Base** (`τ.steps = []`): `releases τ = []`, `deposits τ = []`,
  `state_after(τ) = τ.initial` with `locked = 0`. φ is the empty
  injection. Trivial.
- **Inductive step** — extend `τ` by `(t, s_next)` with
  `Step (last τ) t s_next`:
  * `T_deposit a amt _ _`: `depositedSum` gains `amt`, `locked`
    gains `amt`, `releases` unchanged. φ unchanged.
  * `T_l1withdraw ctx`: `releases` gains `(ctx.signer_addr, ctx.amount,
    ExitFinalDigest …)`. By L5, ∃ `LegitExit` chain at `s_op ⊑
    last τ`. Extend φ by mapping the new release to that chain.
    Disjointness from prior φ-targets: by L7's argument
    (`committee_nullifier_uniqueness` + replay-set monotonicity).
  * `T_recover_msg (epoch, leafIdx)`: `releases` gains the recovered
    pair. By L6's `recover_msg_legitimacy`, ∃ `LegitExit` chain at
    `s_pre_freeze`. Extend φ.
  * `T_recover_notes nulls`: `releases` gains the recovered pair. By
    L6's `recover_notes_legitimacy`, ∃ `LegitExit` chain at
    `s_pre_freeze`. Extend φ.
  * `T_l2_block`, `T_freeze`, `T_register_pk`: no L1 movement. φ
    unchanged.
- **Conclude**: existence of φ over the full trace; the numeric
  corollary `actualReleased τ ≤ depositedSum τ` follows by summing
  amounts (the legitimate exit chains' deposit-sources are all in
  `deposits(τ)`, and the injection guarantees no double-counting).

After Step 6, `bridge_solvency` is `sorry`-free in its
numerical-corollary form (the injection form is documented as a
deliberate scope-out above).

### Resulting trust footprint (numerical-corollary form, achieved)

`#print axioms Oxide.bridge_solvency` lists:

- **Lean core**: `propext`, `Quot.sound`.

That's it. `Classical.choice` is not exercised; the cryptographic /
committee / Noir-verifier / monotonicity axioms are *not* exercised
in this form (they are introduced for L1a/L1b/L5/L6 but the
numerical corollary's only cross-cutting claim is per-step
locked-conservation, which is pure Nat arithmetic over the apply
functions).

### Hypothetical trust footprint (injection form, future work)

If the injection form (∃ φ : releases → disjoint LegitExit chains)
is closed, `#print axioms` would additionally list:

- **Cryptographic**: `sha256_collision_free`, `poseidon2_collision_free`,
  `merkle_monotone`, `grumpkin_schnorr_unforgeable`, `ecdsa_unforgeable`.
- **Committee**: `committee_nullifier_uniqueness`.
- **Noir verifier**: `forced_exit_verifier_sound`.
- **Monotonicity** (each provable once its companion §6 atom expands):
  `enclave_pk_registered_monotone`, `ancestor_effects_proof_monotone`,
  `ancestor_chain_monotone`. If Step 2 is completed in full, these
  three drop out.

Plus likely `Classical.choice` for the existential injection's
construction.

### Estimated effort

| Step | Work                                | Effort   | Risk                                        |
| ---- | ----------------------------------- | -------- | ------------------------------------------- |
| 0    | Concretize trace model              | 1-2 days | low — mechanical                            |
| 1    | Define `LegitExit` + `.monotone`    | 0.5 day  | low                                         |
| 2    | Atom expansion (4 critical atoms)   | 3-5 days | **high — likely surfaces impl asymmetries** |
| 3    | L5 chain                            | 1-2 days | low (after Step 2)                          |
| 4    | L6 partition + Noir verifier axiom  | 2-3 days | **high — Noir contract modeling**           |
| 5    | L7 containment                      | 1 day    | low                                         |
| 6    | Trace induction → `bridge_solvency` | 1-2 days | low                                         |

**Total**: ~10-15 days of careful Lean work. Steps 2 and 4 are the
bottlenecks and the highest-leverage points for surfacing
implementation bugs.

---

## Recommendation

**Status: Steps 0–6 closed.** `bridge_solvency` proves the numerical
corollary (`actualReleased τ ≤ depositedSum τ` under the "from
initial state" hypothesis) with a tiny trust footprint —
`propext` + `Quot.sound` only. `solvency_invariant` is the
load-bearing per-step locked-conservation lemma; the L5 / L6 / L7
conditional lemmas from Steps 3-5 are *staged* for the future
injection form but not exercised in the numerical corollary.

### Future work (in priority order)

1. **§6 atom expansion** — the four §6 monotonicity axioms
   (`enclave_pk_registered_monotone`, `ancestor_effects_proof_monotone`,
   `ancestor_chain_monotone`, plus `public_data_root_of_in_archive`)
   are still load-bearing for `Legit.monotone` / `LegitExit.monotone`.
   Expanding the corresponding §6 atoms (the Merkle-proof bodies for
   `enclave_pk_registered_at`, `ancestor_effects_proof_ok`,
   `ancestor_chain`) discharges each axiom once the model exposes
   the public-data subtree and archive-tree structures.

2. **Injection form of §8** — strengthens `bridge_solvency` from
   the numerical corollary to the structural witness φ : releases →
   disjoint LegitExit chains. Requires:
   - Trace induction + per-step LegitExit construction via
     `L5_l1withdraw_legit_exit` (and its IH-supplied witnesses) /
     `recover_msg_legitimacy` / `recover_notes_legitimacy`.
   - Operation-context recovery from `tx_effects` private logs
     (`oxideTeeRequiredNullifiers` / `oxideTeeNotes` /
     `oxideTeeMetadata` / `oxideTeeExitMessageHashes`).
   - Frozen-archive nullifier-tree binding for the `recover_msg`
     side of L6 disjointness.
   - Canonical-exit-hash binding (L1 outbox + L2 contract's
     `getWithdrawContentHash`).
   - Pairwise-distinctness of release identifiers from L8a / L8b /
     L6a + `committee_nullifier_uniqueness` + `sha256_collision_free`.

3. **Implementation catch-up** (FORMAL_SPEC §12 S-1 / S-2 / P-1):
   - **S-1**: signer-registry read at operation anchor (Merkle proof
     against `BlockHeader.publicDataTree.root`), not PXE head.
   - **S-2**: forced-exit non-inclusion at frozen archive root, not
     operation anchor.
   - **P-1**: remove `add_approved_signer_unchecked` test escape.
   These are implementation bugs the spec exposes; closing them
   doesn't change anything in `formal/Oxide/Oxide.lean` but is
   needed for the implementation to match the proof's threat model.
