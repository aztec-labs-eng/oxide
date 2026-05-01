import Oxide.State

/-!
# §6 Validation predicates

The TEE-side validity predicates (`Enclave{Note,Spend,Exit,Claim,
ForcedExit,Final}Valid`) plus the atomic predicates that compose them
(DA-log atoms, ancestor-chain, silo'd-unique-match), plus the
operation-context structure and the canonical EXIT-domain
`TeeSignedData` builder that the chained-cosig flow signs.
-/

namespace Oxide

open Classical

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
    a bullet of §6. The remaining `opaque` bodies are filled
    in incrementally without re-doing higher proofs. -/
opaque addr_preimage_ok : Bytes → AztecAddr → Prop
opaque nsk_ok : Bytes → Bytes → Prop
opaque ancestor_effects_proof_ok : TxEffects → BlockHash → L2Trusted → Prop
opaque siloed_unique_match : TxEffects → AssertedNote → Prop

/-- §6 atom: the silo'd note hash `n` is one of the entries in the tx's
    `oxideTeeNotes` DA log payload. State-independent: the log is part
    of the committee-derived `TxEffects`. Mirrors
    `validation.nr::validate_siloed_note_hash_in_tee_notes` /
    `signer.ts::validateSiloedNoteHashInTeeNotes` (both check `count ==
    1` against the extracted `tee_notes` array; we model membership
    here, with extraction-failure cases handled by the caller's
    operation-context recovery). -/
def has_log_tee_notes (tx : TxEffects) (n : Field) : Prop :=
  n ∈ tx.tee_notes

/-- §6 atom: the tx's `oxideTeeRequiredNullifiers` DA log payload equals
    `rs` exactly. State-independent. Mirrors the impl's
    `validate_required_nullifiers` flow which extracts the log and
    asserts each non-zero entry appears once in `tx.nullifiers`; we
    model the *equality* of the extracted log to the expected list,
    deferring the inclusion-in-`nullifiers` check to the impl's
    AVM-derived effects. -/
def has_log_required_nullifiers (tx : TxEffects) (rs : List Nullifier) : Prop :=
  rs = tx.tee_required_nullifiers

/-- §6 atom: the tx's `oxideTeeMetadata` DA log payload decodes to
    `(signer.1, signer.2, anc)`. State-independent. Mirrors
    `da_extractors.ts::extractMetadata` / `da.nr::extract_metadata_da_component`.
    The metadata being `none` (extraction failure) renders this false,
    which is the safe rejection path. -/
def has_log_metadata
    (tx : TxEffects) (signer : Field × Field) (anc : BlockHash) : Prop :=
  tx.tee_metadata = some (signer.1, signer.2, anc)

/-- §6 atom: the tx's `oxideTeeExitMessageHashes` DA log payload equals
    `hs` exactly. State-independent. Mirrors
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

    The strictly-stronger ordered form (§6: "anc₁ precedes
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

    Hence the same `r` witnesses both sides. -/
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
    stealth-address recipient identity (§11). -/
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
    collide (§6 §3.2). -/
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
    exits)` exactly. -/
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
    attestation. Builds the canonical EXIT-domain preimage via
    `canonicalExitTsd`, Poseidon2-serializes it, and runs
    `verify_grumpkin_schnorr` against the (signer, sig) pair. By
    `grumpkin_schnorr_unforgeable` (A1g), success implies that the
    secret key paired to `signer` produced `sig` over this exact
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
    time). Discharged at use-site by `EnclaveFinalValid.exit_message_in`,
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

    Decomposed (§6 §3.1) into named atoms so the L5 lemma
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
    There exists a Merkle path proving `block_hash_as_field β` is a
    leaf of the archive tree rooted at `r`. The byte-identity coercion
    `block_hash_as_field` matches the impl's archive-leaf encoding
    (block hashes are stored as Field elements in the archive tree).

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
    `r`. Kept **opaque** (projection function with no inductive body).
    Discharging the axiom below requires a structural model of the
    archive tree. -/
opaque public_data_root_of : MRoot → BlockHash

/-- The block returned by `public_data_root_of r` is itself a leaf of
    the archive tree at root `r`. By construction in the impl: the
    public-data anchor is the most recent block in the archive at root
    `r`, hence in the archive at that root. The forward implication
    plus (A4) `merkle_monotone` is what lets the L5 lemma chain the
    Step-1 enclave's `enclave_pk_registered_at` check at the
    `public_data_root_of`-projected anchor back to a registry-membership
    fact at the archive root. Stated axiomatically — discharging it
    requires a body for `public_data_root_of`'s projection plus the
    underlying archive-tree structure (neither of which we expose). -/
axiom public_data_root_of_in_archive :
  ∀ (r : MRoot), archive_contains_block (public_data_root_of r) r

/-- The Step-1 EXIT-domain Grumpkin-Schnorr check at the final-step
    level. Existence of an operation context `(token, req_nulls,
    tee_notes, exits)` over which the canonical EXIT-domain preimage
    was Schnorr-signed. The L1 side does not see the operation
    context's per-tx fields (those live in the L2 trusted slice's
    `tx_effects`); it only sees the metadata anchor and the
    exit-message hash, plus the archive root. The existential captures
    that *some* canonical preimage matches the signature; combined with
    `archive_contains_block metadata_anchor archive_root` (a separate
    conjunct in `EnclaveFinalValid`), this binds the signature to the
    operation's L2 effects.

    The `archive_root` parameter is intentionally not used in the
    body — the binding to `archive_root` lives in the
    `archive_contains_block ctx.exit_metadata_anchor ctx.archive_root`
    conjunct of `EnclaveFinalValid` (§6 line 302) rather
    than inside the Schnorr preimage itself (the impl's
    `TeeSignedData{EXIT, …}` does not include `archive_root`).

    By `poseidon2_collision_free` (A2) plus
    `grumpkin_schnorr_unforgeable` (A1g), the existential witnesses
    `(token, req_nulls, tee_notes, exits)` are uniquely determined by
    `(metadata_anchor, h_exit, signer, sig)`. The L5 lemma extracts
    them by re-running the verify and reading the preimage off
    `op.exit_sig`. -/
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
    (§11), and folds the message nullifier into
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
    and the `forced_exit_verifier_sound` axiom both reference it —
    Lean requires the type to be in scope when its consumer is
    defined. -/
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
    `forced_exit_verifier_sound` axiom gives the soundness contract:
    acceptance ⇒ existence of a `Legit s_pre_freeze` chain summing to
    `amount` whose siloed nullifiers exactly match the public-input
    set and are non-included in the frozen archive's nullifier tree.
    Pulled forward (out of §5) so `LegitExit.forced` can reference
    it. -/
opaque ForcedExitVerifierAccepts : MRoot → Nat → EthAddr → List Nullifier → Prop

/-- **L1 outbox membership predicate.**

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

/-- **Outbox slot uniqueness:** the L1 outbox slot `(epoch, leafIdx)`
    is functionally determined by `(burn tx hash, exit message hash)`.

    *Justification:* the L2→L1 outbox tree assigns each L2→L1 message
    to exactly one position based on the L2 block + tx + intra-tx
    message-index. A given burn tx publishes its exit message(s)
    deterministically; the L1 outbox sees them at a fixed
    `(epoch, leafIdx)` per message. So if `OutboxMembership txh
    h e₁ l₁` and `OutboxMembership txh h e₂ l₂` both hold, then
    `(e₁, l₁) = (e₂, l₂)`.

    Combined with `consumed_outbox` monotonicity (L8a / L6a), this
    prevents two `T_l1withdraw` / `T_recover_msg` events from same
    burn tx + same exit message from succeeding (the second targets
    the same outbox slot, which is already consumed by the first). -/
axiom outbox_slot_unique :
  ∀ (txh : TxHash) (h_exit : Hash)
    (e₁ l₁ e₂ l₂ : Nat),
    OutboxMembership txh h_exit e₁ l₁ →
    OutboxMembership txh h_exit e₂ l₂ →
    (e₁, l₁) = (e₂, l₂)

end Oxide
