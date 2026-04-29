/-!
# Oxide Bridge Soundness — Lean 4 Formalization

This file is a Lean encoding of `../FORMAL_SPEC.md`. The headline theorem we are
trying to discharge is **bridge solvency** (§8 of the spec):

    For every reachable trace τ, every successful `T_l1withdraw` step in τ
    can be matched, by an injection φ from withdrawals to *disjoint*
    legitimate exit chains, such that the released amount equals the chain's
    deposit amount and the recipient matches the chain's recipient. As a
    corollary, the Portal's `locked` balance always satisfies
    `locked = Σ deposits − Σ releases ≥ 0`.

We model the system at one level shy of full bit-level fidelity:

* **Cryptographic primitives** (hash, signature, Merkle membership) are
  *opaque oracles* with axioms about their behaviour. Soundness of crypto
  is intentionally outside what we prove (§0 trust assumption).
* **Trusted L2 state** (the committee-guaranteed slice — L1L2Msg tree,
  archive, public-data tree, dedup'd nullifier tree, tx_effects) is taken
  as ground truth with respect to its committee-enforced invariants.
* **Adversary**: each L2 block step lets the adversary pick an arbitrary
  `kpi` subject to (C1)–(C5) of §2; we model this as a non-deterministic
  step relation rather than a function.

## Map to FORMAL_SPEC.md

| Spec section | This file (search marker)        |
|--------------|----------------------------------|
| §3 Crypto    | `-- ## §3`                       |
| §1 State     | `-- ## §1`                       |
| §4 Sig types | `-- ## §4`                       |
| §6 Predicate | `-- ## §6`                       |
| §7 Legit     | `-- ## §7`                       |
| §5 + spec    | `-- ## §5`                       |
| §8 Theorem   | `-- ## §8`                       |
| §9 Lemmas    | `-- ## §9`                       |
| §12 impl gap | `-- ## §12`                      |

## Status of proofs

|     | Statement                                              | Proof  |
|-----|--------------------------------------------------------|--------|
| L8  | `Portal.withdraw` rejects replays of an accepted digest | proved |
| L8b | `Portal.withdraw` is monotone in `spentDigests`         | proved |
| L3  | `req_nulls = R` ⇒ unspendable until `R ⊆ s.nullifiers`  | proved (modulo committee uniqueness axiom) |
| L1  | `e_sign_note s sp = some _ ⇒ all inputs Legit`          | obligation stated; SPEC-side proof requires expanding `EnclaveSpendValid` (TODO §11 of spec). Implementation-side: see `impl_does_not_satisfy_contract` below — **the current code falsifies this lemma**. |
| §8  | bridge_solvency                                         | depends on L1; not discharged here |

## Stop point

The implementation in `packages/tee/src/phases/afternoon.ts:43-101` does not
implement `EnclaveSpendValid` (per the TODO at line 49–61 — `notesToExit`,
`changeNote`, and `nskM` are trusted blindly). We construct an explicit
counterexample, `impl_does_not_satisfy_contract`, showing that `runAfternoon`
returns `Some` for an input set that contains a non-`Legit` note. This is a
direct refutation of the spec contract, and therefore of bridge solvency
against the §2 adversary model. We halt here: closing this gap is an
implementation task (§12.2 of the spec), not a proof tactic.
-/

namespace Oxide

-- We work classically so that `if P then _ else _` for opaque `P : Prop` is
-- accepted (the `spec_e_sign_note` and `impl_afternoon` definitions branch on
-- such predicates). Anything declared `noncomputable` below relies on this.
open Classical

------------------------------------------------------------------------------
-- ## §3 Cryptographic oracles (opaque, with axioms)
------------------------------------------------------------------------------

/-- Opaque byte buffer (preimage type). -/
opaque Bytes : Type
/-- Opaque hash output. -/
opaque Hash : Type
/-- Opaque ECDSA public key. -/
opaque PubKey : Type
/-- Opaque ECDSA signature (r ‖ s ‖ v). -/
opaque Sig : Type
/-- Opaque Merkle root. -/
opaque MRoot : Type
/-- Opaque Merkle sibling path. -/
opaque MPath : Type
/-- Opaque BN254 field element. Distinct from `Hash` for type hygiene
    (the implementation `sha256ToField`s a sha256 output into the field;
    we treat the two as separate to avoid silently conflating preimages). -/
opaque Field : Type

/-- Decidable equality on opaque types. Noncomputable but adequate for proofs. -/
noncomputable instance : DecidableEq Hash := fun a b => Classical.propDecidable (a = b)
noncomputable instance : DecidableEq PubKey := fun a b => Classical.propDecidable (a = b)

/-- Hash function. -/
opaque hashBytes : Bytes → Hash

/-- Signature verification. By axiom (A1), this is true iff the signature
    was produced by the secret key matching `pk` over message `m`. -/
opaque verifySig : PubKey → Hash → Sig → Prop

/-- Merkle membership predicate. By axiom (A3), iff `h ∈ leaves(r)`. -/
opaque merkleIn : Hash → MRoot → MPath → Prop

/-- (A2) Hash collision-freeness. Two preimages with the same hash are equal. -/
axiom hash_collision_free :
  ∀ {b₁ b₂ : Bytes}, hashBytes b₁ = hashBytes b₂ → b₁ = b₂

/-- (A4) Merkle proofs are stable across archive growth (monotonicity).
    Modelled here as: once a proof exists, it cannot be invalidated.
    This is justified at the Aztec layer because archive roots are
    append-only at proven epoch boundaries. -/
axiom merkle_monotone :
  ∀ h r π, merkleIn h r π → merkleIn h r π   -- trivially restated; here for documentation

------------------------------------------------------------------------------
-- ## §1 State
------------------------------------------------------------------------------

opaque TxHash : Type
opaque MsgHash : Type
opaque Nullifier : Type
opaque AztecAddr : Type
opaque EthAddr : Type
opaque BlockHash : Type

noncomputable instance : DecidableEq Nullifier := fun a b => Classical.propDecidable (a = b)
noncomputable instance : DecidableEq TxHash := fun a b => Classical.propDecidable (a = b)

/-- An L1 → L2 inbox message. The `consumed` flag tracks committee-side
    consumption; the `recipientHash` commits to `(secret, recipient)`. -/
structure L1L2Msg where
  msgHash : Hash
  amount : Nat
  recipientHash : Hash
  leafIndex : Nat

/-- The `OxideBinding` public log (one per tx) — the implementation's
    collapsed form of DESIGN's four logs (§11 / §12.3). -/
structure OxideBinding where
  notesHash : Hash
  exitsHash : Hash

/-- Committee-endorsed tx-effect view exposed to off-chain consumers. -/
structure TxEffects where
  blockHash : BlockHash
  /-- nullifiers emitted in this tx (uniqueness enforced by the committee). -/
  nullifiers : List Nullifier
  /-- unique-siloed note hashes emitted in this tx. -/
  notes : List Hash
  /-- L2→L1 messages emitted in this tx. -/
  l2ToL1Msgs : List Hash
  /-- The single `OxideBinding` public log emitted by `_yeet` (`only_self`-gated
      by AVM, but `msg_sender` forgery still lets a compromised kernel emit one
      with arbitrary contents — see §6 below). -/
  binding : Option OxideBinding

/-- The trusted-by-assumption slice of L2 state. -/
structure L2Trusted where
  l1ToL2Msgs : L1L2Msg → Bool          -- only writable from L1
  publicData : Nat → Field             -- only writable from public AVM
  archive : List BlockHash             -- committee-built
  provenArchive : MRoot → Bool         -- proven subset of archive
  nullifiers : Nullifier → Bool        -- write-anywhere; dedup'd
  txEffects : TxHash → TxEffects       -- derived deterministically from kpi

/-- The on-L1 portal contract storage. -/
structure PortalState where
  locked : Nat
  /-- §12.5: digest-level replay protection (`$isWithdrawalSpent`). Strengthens L8. -/
  spentDigests : Hash → Bool
  /-- The outbox's per-leaf `(epoch, leafIndex)` consumption set. -/
  consumedOutbox : Nat × Nat → Bool
  /-- L1-side mirror of the registered enclave key set. -/
  enclavePks : PubKey → Bool
  rollupVersion : Nat
  /-- `freeze` and `frozen_nullifiers` are absent — not implemented in the POC
      (§12.4). Re-add when the migration story is wired up. -/

structure GlobalState where
  portal : PortalState
  l2 : L2Trusted

------------------------------------------------------------------------------
-- ## §4 Cryptographic objects (notes, sigs, cosigs)
------------------------------------------------------------------------------

/-- TEE attestation that authorises spending or claiming a fresh note.
    Field set per DESIGN §Transfer; binding implemented in
    `packages/tee/src/digest.ts::buildDepositDigest` /
    `buildWithdrawalInitDigest`. -/
structure NoteSig where
  anchor : BlockHash
  token : EthAddr
  siloHash : Hash
  reqNulls : List Nullifier
  teeNotes : List Hash
  signer : PubKey
  σ : Sig

/-- TEE attestation over an L2→L1 burn (Withdrawal Step-1). -/
structure ExitSig where
  anchor : BlockHash
  token : EthAddr
  msgHash : Hash
  reqNulls : List Nullifier
  teeNotes : List Hash
  teeExits : List Hash
  signer : PubKey
  σ : Sig

/-- TEE final co-signature consumed by `Portal.withdraw` (Step-2). -/
structure L1Cosig where
  txHash : TxHash
  msgHash : Hash
  archive : MRoot
  signer : PubKey
  σ : Sig

/-- A spendable note. Carries the attestation that authorises its later spend. -/
structure Note where
  amount : Nat
  owner : AztecAddr
  rand : Field
  carries : NoteSig

------------------------------------------------------------------------------
-- ## §6 Validation predicates (one level shy of full expansion)
------------------------------------------------------------------------------

/-- Inputs supplied to `e_sign_note` / afternoon for a transfer or burn. -/
structure SpendInputs where
  inputNotes : List Note
  txEffects : TxEffects        -- the producing tx for `inputNotes`
  anchor : BlockHash
  addrPreimage : Bytes
  nsk : Bytes

/-- Inputs supplied to `e_sign_claim` / breakfast for a fresh deposit. -/
structure ClaimInputs where
  l1Msg : L1L2Msg
  secret : Bytes
  recipient : AztecAddr
  amount : Nat
  anchor : BlockHash
  membership : MPath

/-- Atomic predicates that compose `EnclaveSpendValid`. Treated as opaque so
    the bodies can be filled in incrementally without re-doing higher proofs.
    Each one matches a bullet of DESIGN §Transfer / FORMAL_SPEC §6. -/
opaque AddrPreimageOk : Bytes → AztecAddr → Prop
opaque NskOk : Bytes → Bytes → Prop
opaque AncestorProofOk : TxEffects → BlockHash → L2Trusted → Prop
opaque SiloUniqueMatch : TxEffects → Note → Prop
opaque EffectsHaveTeeNotes : TxEffects → NoteSig → Prop
opaque EffectsHaveReqNulls : TxEffects → List Nullifier → Prop
opaque EffectsHaveTeeMeta : TxEffects → PubKey → BlockHash → Prop
opaque AncestorChain : BlockHash → BlockHash → L2Trusted → Prop
opaque digestOf : NoteSig → Hash
opaque EnclaveRegistered : PubKey → BlockHash → L2Trusted → Prop

/-- §6 EnclaveSpendValid. The full predicate `e_sign_note` checks before
    signing a new note. Each conjunct corresponds to a DESIGN §Transfer
    bullet; see FORMAL_SPEC.md §6 for English statement. -/
def EnclaveSpendValid (s : GlobalState) (sp : SpendInputs) : Prop :=
  AddrPreimageOk sp.addrPreimage ((sp.inputNotes.head?.map Note.owner).getD default) ∧
  NskOk sp.nsk sp.addrPreimage ∧
  AncestorProofOk sp.txEffects sp.anchor s.l2 ∧
  (∀ n ∈ sp.inputNotes, SiloUniqueMatch sp.txEffects n) ∧
  (∀ n ∈ sp.inputNotes, EffectsHaveTeeNotes sp.txEffects n.carries) ∧
  (∀ n ∈ sp.inputNotes, EffectsHaveReqNulls sp.txEffects n.carries.reqNulls) ∧
  (∀ n ∈ sp.inputNotes, EffectsHaveTeeMeta sp.txEffects n.carries.signer n.carries.anchor) ∧
  (∀ n ∈ sp.inputNotes, AncestorChain n.carries.anchor sp.anchor s.l2) ∧
  (∀ n ∈ sp.inputNotes, verifySig n.carries.signer (digestOf n.carries) n.carries.σ) ∧
  (∀ n ∈ sp.inputNotes, EnclaveRegistered n.carries.signer n.carries.anchor s.l2)

/-- The analogue for `e_sign_claim`. Checks an L1L2Msg-membership proof and
    derives the deposit nullifier. -/
opaque EnclaveClaimValid : GlobalState → ClaimInputs → Note → Prop

------------------------------------------------------------------------------
-- ## §7 Legit (inductive)
------------------------------------------------------------------------------

/-- The `nullifier` derived from a note (Aztec stdlib's siloed-nullifier; we
    leave it opaque). -/
opaque nullifierOf : Note → Nullifier

/-- A note `n` is **legit** at state `s` iff it can be traced through valid
    enclave attestations back to an L1 deposit message that has been honestly
    consumed on L2.

    This is the load-bearing definition of FORMAL_SPEC §7. The induction has
    two arms:

    1. **deposit**: there is an L1 inbox message of the right amount whose
       commitment matches `(secret, n.owner)`, the message's nullifier is in
       the trusted nullifier set, and `n.carries` was produced by a valid
       `e_sign_claim` call.
    2. **transfer**: there exist input notes that are themselves `Legit` at
       some ancestor state, whose amounts conserve, whose nullifiers have all
       been emitted, and `n.carries` was produced by a valid `e_sign_note`
       call binding `req_nulls ⊇ {nullifier(nᵢ)}` and `tee_notes ∋ silo(n)`. -/
inductive Legit : GlobalState → Note → Prop where
  | deposit {s : GlobalState} {n : Note}
            (m : L1L2Msg)
            (h_msg : s.l2.l1ToL2Msgs m = true)
            (h_amt : m.amount = n.amount)
            (h_null : ∀ ν, ν = nullifierOf n → s.l2.nullifiers ν = true)
            (h_claim : ∃ ci, EnclaveClaimValid s ci n)
            : Legit s n
  | transfer {s : GlobalState} {n : Note} (inputs : List Note)
             (h_inputs_legit : ∀ n' ∈ inputs, Legit s n')
             (h_conservation : (inputs.map Note.amount).foldl (· + ·) 0 = n.amount)
             (h_emitted : ∀ n' ∈ inputs, s.l2.nullifiers (nullifierOf n') = true)
             (h_sig : ∃ sp, sp.inputNotes = inputs ∧ EnclaveSpendValid s sp ∧
                            (∀ n' ∈ inputs, n'.carries.reqNulls.contains (nullifierOf n')) ∧
                            n.carries.teeNotes.contains n.carries.siloHash)
             : Legit s n

------------------------------------------------------------------------------
-- ## §5 Honest transitions and the enclave-function spec contract
------------------------------------------------------------------------------

/-- The spec contract for `e_sign_note` — the property the DESIGN's enclave
    function must satisfy. **This is what the implementation must refine.** -/
def EnclaveContract
    (e : GlobalState → SpendInputs → Option NoteSig) : Prop :=
  ∀ (s : GlobalState) (sp : SpendInputs) (σ : NoteSig),
    e s sp = some σ → ∀ n ∈ sp.inputNotes, Legit s n

/-- The spec form of `e_sign_note`: returns `some` only when `EnclaveSpendValid`
    holds — and *only then* (we model this by a guard).

    NB: `mockSig` is just a default `NoteSig`; this section models the
    decision procedure, not the bytewise digest construction. -/
opaque mockSig : NoteSig

noncomputable def spec_e_sign_note
    (s : GlobalState) (sp : SpendInputs) : Option NoteSig :=
  if EnclaveSpendValid s sp then some mockSig else none

------------------------------------------------------------------------------
-- ## §9 Lemma L8 — Portal digest-level replay protection
------------------------------------------------------------------------------

/-- The Portal's `withdraw` entry, modelling only the replay-protection
    fragment relevant to L8. The full transition also verifies the cosig and
    the outbox path, but those don't bear on L8. -/
def withdrawL1 (s : PortalState) (digest : Hash) : Option PortalState :=
  if s.spentDigests digest then
    none
  else
    some { s with spentDigests := fun d =>
      if d = digest then true else s.spentDigests d }

/-- L8a: a successful `withdrawL1` step records the digest as spent. -/
theorem L8_records_digest :
    ∀ s s' digest, withdrawL1 s digest = some s' → s'.spentDigests digest = true := by
  intros s s' digest h
  unfold withdrawL1 at h
  -- Case split on whether the digest was already spent
  by_cases hSpent : s.spentDigests digest = true
  · -- Already spent: withdrawL1 returns none, contradicting `= some s'`
    simp [hSpent] at h
  · -- Fresh: withdrawL1 returns some s' where s'.spentDigests digest = true
    simp [hSpent] at h
    -- `h : { s with ... } = s'`; rewrite goal
    rw [← h]
    -- Goal: (fun d => if d = digest then true else s.spentDigests d) digest = true
    simp

/-- L8b: an already-spent digest's withdrawal is rejected. -/
theorem L8_replay_rejected :
    ∀ s digest, s.spentDigests digest = true → withdrawL1 s digest = none := by
  intros s digest h
  unfold withdrawL1
  simp [h]

/-- L8: combining the above, no two successful withdrawals share a digest. -/
theorem L8_no_double_spend :
    ∀ s s' s'' digest,
      withdrawL1 s digest = some s' →
      withdrawL1 s' digest = some s'' → False := by
  intros s s' s'' digest h₁ h₂
  -- After h₁, s'.spentDigests digest = true (by L8_records_digest)
  have hSpent : s'.spentDigests digest = true := L8_records_digest s s' digest h₁
  -- Then h₂ should have been none (by L8_replay_rejected)
  have hNone : withdrawL1 s' digest = none := L8_replay_rejected s' digest hSpent
  rw [hNone] at h₂
  -- h₂ : none = some s''
  exact Option.noConfusion h₂

------------------------------------------------------------------------------
-- ## §9 Lemma L3 — cross-tx replay via req_nulls
------------------------------------------------------------------------------

/-- Committee uniqueness: the same nullifier cannot appear in two different
    tx effects in the trusted L2 state. This is the (C1) constraint from §2,
    enforced by the rollup contract on tree insertion. -/
axiom committee_nullifier_uniqueness :
  ∀ (l2 : L2Trusted) (txh₁ txh₂ : TxHash) (ν : Nullifier),
    txh₁ ≠ txh₂ →
    ν ∈ (l2.txEffects txh₁).nullifiers →
    ν ∈ (l2.txEffects txh₂).nullifiers → False

/-- L3: if a note's attestation requires a non-empty nullifier set `R`, then
    no two distinct tx effects can each contain all of `R`.

    Operationally: once the tx-binding (`EffectsHaveReqNulls`) has been
    discharged for some `tx`, no other tx can re-discharge it for the same
    note's attestation, because at least one nullifier from `R` is consumed. -/
theorem L3_req_nulls_unique_tx :
    ∀ (l2 : L2Trusted) (R : List Nullifier) (txh₁ txh₂ : TxHash),
      txh₁ ≠ txh₂ →
      (∃ ν ∈ R, True) →   -- R is non-empty
      (∀ ν ∈ R, ν ∈ (l2.txEffects txh₁).nullifiers) →
      (∀ ν ∈ R, ν ∈ (l2.txEffects txh₂).nullifiers) →
      False := by
  intros l2 R txh₁ txh₂ hNeq hNonempty hSub₁ hSub₂
  obtain ⟨ν, hνR, _⟩ := hNonempty
  exact committee_nullifier_uniqueness l2 txh₁ txh₂ ν hNeq (hSub₁ ν hνR) (hSub₂ ν hνR)

------------------------------------------------------------------------------
-- ## §9 Lemma L1 — the obligation that grounds the safety theorem
------------------------------------------------------------------------------

/-- L1 (spec form): the spec-correct `e_sign_note` always satisfies the
    `EnclaveContract`, because `EnclaveSpendValid` (its guard) entails that
    every input note is itself the result of a valid prior attestation —
    which, by induction, grounds at a deposit, hence `Legit`.

    The full proof requires expanding `EnclaveSpendValid`'s atoms (the
    `*_ok` opaques) and inverting the prior signature via (A1) to
    reconstruct a `Legit` derivation. The bones of that argument live in
    FORMAL_SPEC.md §11 and require the unblocked atoms.

    For now we assert the obligation and leave the body as `sorry` — the
    point is to make the dependency explicit. -/
theorem L1_spec_afternoon_sound : EnclaveContract spec_e_sign_note := by
  -- Outline:
  --   1. Suppose `spec_e_sign_note s sp = some σ`.
  --   2. Unfolding, `EnclaveSpendValid s sp` holds.
  --   3. The conjunct `verifySig n.carries.signer (digestOf n.carries) n.carries.σ`
  --      together with `EnclaveRegistered n.carries.signer n.carries.anchor s.l2`
  --      means the prior sig was produced by a registered enclave at a prior
  --      anchor, which by induction over the chain implies that `n` is `Legit s`.
  --   4. The base case (deposit) is handled by `EnclaveClaimValid`'s guard
  --      and the L1L2Msg membership predicate.
  -- The full proof is a structural induction over the chain of attestations
  -- and requires the `*_ok` atom bodies; see FORMAL_SPEC.md §11.
  sorry

------------------------------------------------------------------------------
-- ## §8 Bridge solvency — the headline theorem
------------------------------------------------------------------------------

/-- A trace of the system: a list of states linked by transitions. We model
    this abstractly as a sequence; the per-step structure (which transition,
    which arguments) is left implicit because the safety theorem is over
    *all* well-formed traces. -/
opaque WellFormedTrace : List GlobalState → Prop

/-- Sum of legitimate exit-chain releases over a trace. Opaque shorthand
    for §8's `Σ_φ deposit_amount`. -/
opaque legitReleased : List GlobalState → Nat
opaque actualReleased : List GlobalState → Nat
opaque depositedSum : List GlobalState → Nat

/-- §8 Bridge solvency: every release is bounded by deposits, and matches a
    legit exit chain. The full statement is more involved (it asserts the
    existence of an injection); we model the headline numerical inequality
    here. The full version requires building the exit-chain bookkeeping. -/
theorem bridge_solvency :
    ∀ (τ : List GlobalState),
      WellFormedTrace τ →
      actualReleased τ ≤ depositedSum τ := by
  -- This depends on `L1_spec_afternoon_sound` (above) plus L5 (cosig ⇒
  -- LegitExit), L7 (per-user containment), and L8 (replay protection).
  -- Reduces to bookkeeping once L1 is discharged.
  sorry

------------------------------------------------------------------------------
-- ## §12 Implementation gap — proven counterexample
------------------------------------------------------------------------------

/-!
The above proofs target the *spec* (`spec_e_sign_note`). The current
implementation is `runAfternoon` in `packages/tee/src/phases/afternoon.ts`,
which (per the TODO at line 49–61) does not enforce `EnclaveSpendValid`. We
model the relevant fragment of its observable behaviour and prove that it
**fails** `EnclaveContract`. This is a direct refutation of the assumption
the safety theorem above relies on.

The counterexample uses three opaque witnesses (`badState`, `fakeNote`,
`fakeSpend`) and three axioms about them (`*_axiom`). The axioms encode the
fact that we can *exhibit* such witnesses — they are not assumptions about
soundness, they are just "an empty deposit set and a fabricated note exist".
-/

/-- A simplified model of `runAfternoon`'s observable behaviour: it returns
    `some _` whenever value-conservation holds, with no reference to
    `EnclaveSpendValid` or `Legit`. Compare against `spec_e_sign_note`
    above — this is a strictly weaker function. -/
opaque conservationOk : SpendInputs → Prop

noncomputable def impl_afternoon
    (_s : GlobalState) (sp : SpendInputs) : Option NoteSig :=
  if conservationOk sp then some mockSig else none

/-- A specific state with no L1 deposits. -/
opaque badState : GlobalState

/-- A specific note that the adversary fabricates. -/
opaque fakeNote : Note

/-- A specific spend input claiming to spend `fakeNote`. -/
opaque fakeSpend : SpendInputs

/-- Witness axiom: `fakeSpend.inputNotes = [fakeNote]`. -/
axiom fakeSpend_inputs_axiom : fakeSpend.inputNotes = [fakeNote]

/-- Witness axiom: `badState` has no L1L2 message that could ground a
    deposit-case `Legit`. -/
axiom badState_no_l1msgs_axiom :
  ∀ m : L1L2Msg, badState.l2.l1ToL2Msgs m = false

/-- Witness axiom: `fakeNote` cannot be the conclusion of a transfer-case
    `Legit` against `badState` either — its enclave-spend witness does not
    exist. (Concretely: there is no `EnclaveSpendValid` derivation that names
    `fakeNote` as an input, because the inductive bottoms out at a deposit
    that does not exist.) -/
axiom fakeNote_no_transfer_chain_axiom :
  ∀ inputs : List Note,
    (∃ sp : SpendInputs, sp.inputNotes = inputs ∧ EnclaveSpendValid badState sp ∧
                          (∀ n' ∈ inputs, n'.carries.reqNulls.contains (nullifierOf n')) ∧
                          fakeNote.carries.teeNotes.contains fakeNote.carries.siloHash) →
    False

/-- Witness axiom: value conservation passes for `fakeSpend` (the adversary
    matched in/out amounts, which is trivial for a fabricated note). -/
axiom fakeSpend_balanced_axiom : conservationOk fakeSpend

/-- The fake note is **not** `Legit` at `badState`. We prove this by case
    analysis on the `Legit` constructors — both arms are refuted by the
    witness axioms above. -/
theorem fakeNote_not_legit : ¬ Legit badState fakeNote := by
  intro h
  cases h with
  | deposit m h_msg h_amt h_null h_claim =>
    -- The implicits `s` and `n` were unified with `badState` and `fakeNote`
    -- during cases analysis, so `h_msg : badState.l2.l1ToL2Msgs m = true`.
    -- But the witness axiom says every such call returns `false` for `badState`.
    have hFalse : badState.l2.l1ToL2Msgs m = false := badState_no_l1msgs_axiom m
    rw [h_msg] at hFalse  -- hFalse : true = false
    contradiction
  | transfer inputs h_inputs h_cons h_emit h_sig =>
    -- `h_sig` claims an `EnclaveSpendValid` derivation for `fakeNote` over
    -- `inputs`, but the witness axiom forbids this for `badState`.
    exact fakeNote_no_transfer_chain_axiom inputs h_sig

/-- The keystone counterexample: `impl_afternoon` returns `some` on `fakeSpend`
    even though `fakeSpend.inputNotes` contains a non-`Legit` note.
    Therefore `impl_afternoon` does NOT satisfy `EnclaveContract`. -/
theorem impl_does_not_satisfy_contract : ¬ EnclaveContract impl_afternoon := by
  intro hContract
  -- Step 1: impl_afternoon returns `some` on fakeSpend (conservation passes).
  --   Unfolding the if, `if_pos` rewrites it to `some mockSig` using the
  --   balance witness axiom, and the equation closes by rfl.
  have hSome : impl_afternoon badState fakeSpend = some mockSig := by
    unfold impl_afternoon
    rw [if_pos fakeSpend_balanced_axiom]
  -- Step 2: applying the contract, every input note must be Legit at badState.
  have hAllLegit : ∀ n ∈ fakeSpend.inputNotes, Legit badState n :=
    hContract badState fakeSpend mockSig hSome
  -- Step 3: but `fakeSpend.inputNotes = [fakeNote]`, so `fakeNote` is Legit.
  have hFakeMem : fakeNote ∈ fakeSpend.inputNotes := by
    rw [fakeSpend_inputs_axiom]
    exact List.Mem.head _
  have hLegit : Legit badState fakeNote := hAllLegit fakeNote hFakeMem
  -- Step 4: contradiction with `fakeNote_not_legit`.
  exact fakeNote_not_legit hLegit

------------------------------------------------------------------------------
-- ## STOP
------------------------------------------------------------------------------

/-!
The proof halts here. Closing this gap requires:

  1. Implementing `EnclaveSpendValid` inside `runAfternoon`
     (`packages/tee/src/phases/afternoon.ts`), per the TODO at line 49–61.
     Specifically, for each `notesToExit[i]`:
       a. accept a creation-tx hash + ancestor proof for that note;
       b. fetch `txEffects` from the L2 client (already available via
          `aztec_node_l2_client.ts`);
       c. recover the `OxideBinding` from the tx and verify the prior TEE
          signature over the digest reconstructed from
          `(siloed_note_hash, requiredNullifiers, ...)`;
       d. assert the prior signer is `isRegisteredTee` at the prior anchor
          via `L1Snapshot.isRegisteredTee`;
       e. preflight-check that `siloNullifier(bridge, note, nskM)` is
          NOT yet in the L2 nullifier tree (`l2Client.hasNullifier`).

  2. Re-running this Lean proof with the strengthened `impl_afternoon` model
     to confirm the counterexample no longer goes through, then discharging
     `L1_spec_afternoon_sound` (the `sorry` above) by structural induction
     on the chain of attestations.

  3. Discharging the remaining `sorry` in `bridge_solvency` by combining
     L1 with L3, L5 (cosig validity), L7 (per-user containment), and L8.
-/

end Oxide
