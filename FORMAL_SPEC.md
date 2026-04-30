# Oxide Formal Specification (v0.1)

> First-pass formalization target for Lean. Mechanical translation of `DESIGN.md` into a state-transition system with named predicates; predicate bodies are intentionally one level shy of fully expanded (marked `*_ok`) so we can align on shape before committing to detail. See §11 for what the current implementation pins down and §12 for where it still falls short.

## §0 Statement of intent

We prove: **even when the adversary has full control over the private-kernel circuits, the Oxide L1 bridge is solvent.** Concretely, no `T_l1withdraw` (or post-freeze recovery) releases value beyond a chain of legitimate, non-double-spent operations rooted in honest L1 deposits. "Solvent" here is the §8 numerical form — the injection form is the design goal and is being discharged by `formal/TODO.md` Milestones A–H.

What we *assume* (out of proof scope):

- **Cryptographic primitives** — Grumpkin-Poseidon2 Schnorr (L2-side, §3), Secp256k1 ECDSA (L1-side, §3), sha256 / poseidon2 hashes (collision- and preimage-resistant in the random-oracle model), Merkle membership; classical (non-quantum) adversary.
- **Committee-enforced derivations** — AVM execution, `kpi → tx_effects`, tree insertion rules, block/checkpoint/epoch building (see §2 (C1)–(C5)). The committee additionally enforces global uniqueness of every tx's *first nullifier* (load-bearing for `compute_unique_note_hash` cross-tx).
- **TEE security** — three separable assumptions, all currently bracketed by §10:
  - (i) **Hardware attestation correctness.** AWS Nitro produces unforgeable attestation documents.
  - (ii) **PCR0 → key binding.** The attestation document binds the enclave's measurement (PCR0) to a fresh in-enclave-generated key pair (Grumpkin and ECDSA). The signing keys never leave the enclave; the in-enclave RNG is uniformly random and independent of host-supplied entropy. Schnorr nonces are uniformly random per signature (no determinism from a host-influenced seed).
  - (iii) **PCR0 → enclave-code-spec binding.** The PCR0 the registry accepts is exactly the measurement of an enclave image whose runtime semantics implement the §6 validation predicates — no extra signing paths, no skipped checks, no debug back doors. Side-channel, supply-chain, and microarchitectural extraction of the in-enclave key (Foreshadow / ÆPIC / SmashEx / Downfall family) are out of model and treated as registry compromise.
- **L1 enclave-registration is permissionless attestation-checking.** `$teeBindings[eth_addr] = (grumpkin_x, grumpkin_y)` is admitted only when the registration carries an attestation document witnessing that `(eth_addr, (grumpkin_x, grumpkin_y))` was generated *inside* an enclave whose PCR0 matches the spec-pinned measurement. The L1 portal's `addTee` is owner-gated *as a placeholder* in the current implementation; this spec assumes the production registry is a permissionless attestation-checker (DESIGN.md `Setup`, line 91), not the placeholder. Until that lands, the safety theorem is conditional on the owner not registering keys whose attestation predicate would not have admitted them.
- **L1→L2 propagation is content-hash-bound.** The L1→L2 message that mirrors `$teeBindings` into `approved_signers` (`TEEPortal.sol::addTee` → `AssertedTokenContract::consume_signer_registration`) is bound by inbox content hash, so the L2 mirror is at least as restricted as the L1 registry.
- **AssertedToken public surface is closed.** The deployed `AssertedTokenContract` exposes exactly `{constructor, consume_signer_registration}` as public-AVM-callable functions, plus its private functions (`claim`, `transfer`, `withdraw`, `mint`, `publish_da`, `recurse_subtract_balance_internal`). **No public function writes `approved_signers` outside `consume_signer_registration`.** §12.P-1's `add_approved_signer_unchecked` violates this and must be removed before mainnet; until then the safety theorem is conditional on its absence.
- **AssertedToken upgrade is disabled.** `AssertedToken.upgradeDelay = ∞`, set at deployment.
- **L1 owner is honest.** The owner of `TEEPortal.sol` (a) does not call `freeze()` adversarially, (b) does not register attestation-failing keys via `addTee`, and (c) does not call `transferOwnership` / `renounceOwnership` outside operator-blessed migrations. Owner compromise is a liveness failure (the adversary can freeze the bridge unilaterally — see §8 liveness corollary), not a §8 solvency failure.
- **L1 governance Registry is honest.** `REGISTRY.getCanonicalRollup()` reflects the operator-blessed canonical rollup; an adversary does not capture L1 governance to swap canonicality and unlock the public freeze path.
- **L1 finality.** All `T_*` transitions act on the canonical L1 head; reorgs deeper than the assumed finality depth (e.g. one L1 epoch under PoS finality) are out of model.
- **`UNDERLYING` is a vanilla ERC-20.** `safeTransferFrom(x, y, n)` results in `balanceOf(y)` increasing by exactly `n` and `balanceOf(x)` decreasing by exactly `n`. Fee-on-transfer, rebasing, callback (ERC-777), and other balance-changing tokens are explicitly out of model.
- **`FORCED_EXIT_VERIFIER` is the in-spec Noir circuit.** The on-chain verifier address points to a Noir circuit enforcing the public-input semantics of §6 `EnclaveForcedExitValid`: membership of each spent note in the frozen archive's note-hash tree, non-inclusion of each spend nullifier in the frozen archive's nullifier tree, conservation `Σ note.amount = amount`, and recipient binding. Today's deployment uses an `IVerifier`-interface mock (§12.S-3); until the in-spec circuit ships, the safety theorem is conditional on the circuit being installed.

## §1 State

```text
PortalState                                          -- on-L1 portal contract storage (TEEPortal.sol)
  locked                       : Nat                 -- escrowed underlying balance (Σ deposits − Σ releases)
  withdrawals_spent            : Set Field           -- $isWithdrawalSpent: digests already consumed (replay set)
  tee_bindings                 : Map EthAddr GrumpkinKey -- $teeBindings: ECDSA addr ↦ paired Grumpkin (x,y)
  rollup_version               : Nat                 -- ROLLUP_VERSION immutable; migration boundary
  l2_bridge                    : Field               -- $l2Bridge: paired AssertedToken contract addr
  initialized                  : Bool                -- $initialized: one-shot init flag
  caps                         : CapsState           -- rate-limited deposit cap (Caps.sol; orthogonal to safety)
  freeze                       : Option FrozenSnap   -- $frozen + four snapshot fields; irreversible once Some
  forced_exit_nullifiers_spent : Set Field           -- $isForcedExitNullifierSpent: replay set for note recovery

FrozenSnap                                           -- captured atomically by TEEPortal.freeze()
  checkpoint_number  : Nat                           -- $freezeCheckpointNumber
  epoch_number       : Nat                           -- $freezeEpochNumber
  archive_root       : Field                         -- $freezeArchive (last proven archive at freeze time)
  epoch_out_hash     : Field                         -- $freezeEpochOutHash (frozen epoch's outbox accumulator)

L2Trusted                                            -- the committee-guaranteed slice
  l1_to_l2_msgs      : Set L1L2Msg                  -- writable only from L1
  public_data        : Map Slot Field               -- writable only via public AVM; carries `approved_signers`
  archive            : List BlockHeader             -- committee-built
  proven_archive     : Set Root                     -- proven subset of archive
  nullifiers         : Set Nullifier                -- write-anywhere; dedup'd
  tx_effects         : Map TxHash TxEffects         -- derived from kpi

GlobalState ≔ (PortalState, L2Trusted)
```

**State ancestry.** `s' ⊑ s` (read "*s'* is an L2 ancestor of *s*") is the structural-inclusion relation under which every monotone slice of `s'` is contained in `s`'s:

- `s'.archive` is a prefix of `s.archive` (archive is append-only — A4)
- `s'.proven_archive ⊆ s.proven_archive`
- `s'.l1_to_l2_msgs ⊆ s.l1_to_l2_msgs` (committee-enforced append-only — C1, no removal)
- `s'.nullifiers ⊆ s.nullifiers` (committee-enforced append-only with dedup — C1)
- `approved_signers(s') ⊆ approved_signers(s)` (write-once-true via `consume_signer_registration`; §11)
- `s'.tee_bindings ⊆ s.tee_bindings` (registered enclave keys persist; only ever extended via `T_register_pk`)
- `s'.withdrawals_spent ⊆ s.withdrawals_spent`, `s'.forced_exit_nullifiers_spent ⊆ s.forced_exit_nullifiers_spent` (replay sets; §1)

Captured structurally rather than via trace position so that reasoning is local on the pair `(s', s)`. By (A4) and the monotonicity of every honest transition (§5), `s' ⊑ s` iff there exists a sequence of honest transitions taking `s'` to `s`. In particular, if `s' ⊑ s` and a block `β ∈ s'.archive`, then `β ∈ s.archive` and any Merkle-membership proof against `s'.archive` survives in `s`.

## §2 Adversary

For each block the adversary picks `kpi : PrivateToPublicKernelCircuitPublicInputs`. The committee derives `TxEffects(kpi)` and inserts the result subject to:

- (C1) duplicate nullifiers rejected;
- (C2) public-call effects derived faithfully from `kpi.public_call_requests` via AVM;
- (C3) tree-insertion rules followed;
- (C4) blocks / checkpoints / epochs honestly built;
- (C5) `kpi.constants.{chain_id, version}` matches the rollup for inclusion.

Subject to (C1)–(C5), the adversary has free choice of: `note_hashes`, `nullifiers`, `l2_to_l1_msgs`, `private_logs`, `class_log_hashes`, `public_call_requests` (incl. `msg_sender`), `fee_payer`, `gas_used`, `expiration_timestamp`. This subsumes the threat surface enumerated in `attacker-capabilities.md` §`PrivateToPublicKernelCircuitPublicInputs`.

## §3 Cryptographic oracles

```text
verify_grumpkin_schnorr : (pkX,pkY) → [Field] → GrumpkinSig → Prop  -- Poseidon2 challenge (§4)
verify_ecdsa            : EthAddr   → Hash    → EcdsaSig    → Prop  -- Secp256k1, used on L1
hash_sha256             : Bytes  → Hash
hash_poseidon2          : [Field] → Field
merkle_in               : Field → Root → Path → Prop
```

Axioms:

- (A1g) `verify_grumpkin_schnorr (x,y) m σ ↔ ∃ sk ∈ GrumpkinScalar, derive_grumpkin(sk) = (x,y) ∧ schnorr_sign_p2(sk, m) = σ`
- (A1e) `verify_ecdsa addr h σ ↔ ∃ sk ∈ Secp256k1Scalar, ecrecover(h, σ) = addr_from(derive_secp(sk))`
- (A2) `hash_sha256` and `hash_poseidon2` are collision-free
- (A3) `merkle_in e r π → e ∈ leaves(r)`
- (A4) once `r ∈ archive_t` and `merkle_in e r π`, the proof persists for all `t' ≥ t` (archive monotonicity)

## §4 Cryptographic objects

The implementation collapses what DESIGN calls "the enclave's signature" into one parametric preimage, with two on-L1 wrappers for finalization. We mirror that here.

```text
TeeSignedData                                         -- L2-side preimage; signed via Grumpkin-Poseidon2-Schnorr
  domain               : 0 (NOTE) | 1 (EXIT)
  anchor_block_hash    : BlockHash
  token_address        : AztecAddress
  signed_commitment    : Field                        -- siloed note hash (NOTE) or exit msg hash (EXIT)
  required_nullifiers  : [Field; 10]                  -- MAX_EFFECTS, zero-padded
  tee_notes            : [Field; 10]                  -- siloed note hashes the tx binds itself to
  exit_message_hashes  : [Field; 1]                   -- MAX_EXITS, zero-padded
                                                      -- (= teeExits in DESIGN; capped at 1 today)

GrumpkinSig                                           -- 4×Field split of (s, e) over Grumpkin (s_lo,s_hi,e_lo,e_hi)

WithdrawalDigest    = sha256( txHash ‖ exitMessageHash )                        -- TEE-only nullifier of an exit op
ExitFinalDigest     = sha256( DOMAIN_EXIT_FINALIZED(1) ‖ archiveRoot(32)
                              ‖ WithdrawalDigest(32) ‖ messageHash(32) )         -- L1-side preimage; signed via ECDSA
ForcedExitDigest    = sha256( DOMAIN_FORCED_EXIT(1) ‖ archiveRoot ‖ amount
                              ‖ recipient ‖ nullifier_0 ‖ … ‖ nullifier_9 )     -- L1-side; signed via ECDSA

AssertedNote                                          -- L2-private note (asserted_note.nr)
  amount        : u128
  randomness    : Field                               -- prover-chosen, derived from a per-tx seed capsule
  signature     : GrumpkinSig                         -- delivered with the note; not in compute_note_hash
```

A Grumpkin-Schnorr signature over `TeeSignedData` validates iff `verify_grumpkin_schnorr (pkX,pkY) (poseidon2_serialize sd) σ`. An ECDSA signature over a final digest validates iff `verify_ecdsa addr digest σ` and `addr ∈ dom(tee_bindings)`.

## §5 Honest transitions

L1-side, observable to the proof (`l1-contracts/src/oxide/TEEPortal.sol`):

```text
-- user locks `Amount` of underlying and emits an L1L2Msg with `RecipientHash`
-- (which hides the L2 recipient via the stealth-tag construction in §11);
-- gated by Predicate KYC and per-tx / per-rate caps (Caps.sol).
T_deposit         PortalState × Amount × RecipientHash × KycToken → PortalState

-- user releases funds on L1 by presenting (a) the L2→L1 exit message
-- preimage, (b) a TEE ECDSA cosignature over `ExitFinalDigest`, (c)
-- outbox membership proof, (d) a `CheckpointNumber` whose archive root
-- is proven (≤ ROLLUP.getProvenCheckpointNumber()). Updates `withdrawals_spent`
-- and decrements `locked`. Disabled once `freeze` is Some.
T_l1withdraw      PortalState × ExitMsg × L1Cosig × OutboxProof × CheckpointNumber → PortalState

-- emergency / migration action: writes a `FrozenSnap` into `freeze` and
-- disables the normal withdraw path. Open to the owner unconditionally,
-- and to anyone once the rollup is no longer canonical (REGISTRY.getCanonicalRollup()).
-- Irreversible.
T_freeze          PortalState                                       → PortalState

-- post-freeze recovery for L2 withdrawals already initiated before the freeze.
-- For epochs ≤ freeze epoch: outbox consume + (only when in the freeze epoch)
-- a Merkle membership against `freeze.epoch_out_hash` with matching path length;
-- TEE cosig is anchored to `freeze.archive_root`.
T_recover_msg     PortalState × ExitMsg × OutboxProof × FrozenProof × L1Cosig → PortalState

-- post-freeze recovery for users who never initiated an L2 withdrawal: a Noir
-- proof shows the user owned unspent notes in the frozen archive summing to
-- `Amount`. Each provided nullifier is checked against (and added to)
-- `forced_exit_nullifiers_spent` for replay protection. Public inputs:
-- (archiveRoot, amount, recipient, nullifier_0..n) padded to 13 slots.
T_recover_notes   PortalState × NoirProof × Set Nullifier × Recipient × Amount × L1Cosig → PortalState

-- registers a TEE: writes the (eth_addr, grumpkin_x, grumpkin_y) binding into
-- `$teeBindings` AND emits an L1→L2 message that the AssertedToken contract
-- consumes via `consume_signer_registration` to mirror the Grumpkin key into
-- `approved_signers` on L2. The two writes are bound by the inbox content hash.
T_register_pk     PortalState × EthAddr × (Field,Field) → PortalState × L1L2Msg
```

**Type glossary.**

- `Amount : Nat` — token amount, must fit `u128`.
- `RecipientHash : Field` — `sha256_to_field(DOMAIN_MAGIC(16) ‖ chainId(32) ‖ portal(32) ‖ stealth_tag(32))`, where `stealth_tag = sha256_to_field(secret(32) ‖ recipient(32))` (§11). Hides the L2 recipient from L1 observers.
- `KycToken` — opaque `IPredicate.verify` input; black-boxed (§10).
- `ExitMsg : { recipient, amount }` — preimage of the L2→L1 message content, ABI-encoded as `withdraw(address,uint256)`.
- `L1Cosig` — `(ExitFinalDigest, signer_addr, σ)` for `T_l1withdraw` / `T_recover_msg`; `(ForcedExitDigest, signer_addr, σ)` for `T_recover_notes`. In every case `signer_addr ∈ dom(tee_bindings)`.
- `OutboxProof` — `(epoch, leafIndex, currentPath)` consumed by `IOutbox.consume`; the rollup outbox is the source of truth for L2→L1 message membership.
- `CheckpointNumber : Nat` — proven-checkpoint index passed into `Rollup.archiveAt` to retrieve the archive root the cosig commits to; the L1 rejects unless `CheckpointNumber ≤ ROLLUP.getProvenCheckpointNumber()`.
- `FrozenProof` — Merkle path `_frozenPath` against `freeze.epoch_out_hash`, only required when `epoch == freeze.epoch_number`.
- `NoirProof` — ZK proof verified by `FORCED_EXIT_VERIFIER.verify(_proof, publicInputs)` showing ownership of unspent notes in the frozen archive (§DESIGN `withdrawFrozenNotes`).
- `L1L2Msg` for `T_register_pk` — `sendL2Message(actor=l2_bridge, content=sha256_to_field(abi("register_signer(address,bytes32,bytes32)", tee, x, y)), CONSTANT_SECRET_HASH)`.

L2-side, opaque to L1 except via `archive` / `public_data` reads:

```text
-- one block of effects from an adversarial kpi (§2): updates `tx_effects`,
-- `nullifiers`, and (for honest public calls) `public_data`. Adversarial only
-- in what kpi is chosen — kpi → effects derivation is committee-enforced.
T_block_step      L2Trusted × kpi      → L2Trusted

-- committee consumes an inbox L1L2Msg. Two arms:
--   (a) deposits enqueued by T_deposit, claimed in L2 via `claim`
--       (claim-nullifier folded into a downstream NOTE attestation's
--       required_nullifiers — see §6 EnclaveClaimValid);
--   (b) signer registrations enqueued by T_register_pk, consumed via
--       `consume_signer_registration` which writes `approved_signers`
--       into `public_data`.
-- Both arms are bound by the inbox content hash, so the L1 portal and
-- the L2 contract see the same payload byte-for-byte.
T_l1_to_l2        L2Trusted × L1L2Msg  → L2Trusted
```

Enclave functions (pure, stateless — no I/O beyond their inputs). The current code packages all four roles into one `TeeSigner` class (`yarn-project/end-to-end-oxide/src/tee/signer.ts`); the spec keeps them as separate logical entry points so legitimacy is straightforward to define.

```text
-- attests creation of a "claim" note backed by an unconsumed L1 deposit: a
-- DepositClaim is folded into TokenOperation.deposits, and signTokenOperation
-- emits one Grumpkin-Schnorr per created note. (e_sign_claim is the deposit
-- arm of e_sign_note.)
e_sign_claim   ClaimInputs           → Option GrumpkinSig

-- attests creation of a transferred / change note, with no exit. Validates
-- each spent note end-to-end (§6) and conserves value.
e_sign_note    SpendInputs × OutNote → Option GrumpkinSig

-- attests an exit + optional change: produces (i) Grumpkin-Schnorr for any
-- change note, (ii) Grumpkin-Schnorr for the exit message under domain=EXIT.
e_sign_exit    SpendInputs × ExitMsg → Option (Option GrumpkinSig × GrumpkinSig)

-- step-2 of withdrawal: once the burn tx is included and the archive root
-- is proven, produces the Secp256k1 ECDSA signature over `ExitFinalDigest`.
e_sign_final   FinalInputs           → Option L1Cosig

-- step-2 of forced exit: produces the Secp256k1 ECDSA signature over
-- `ForcedExitDigest` after re-validating the spent notes against the
-- frozen archive (incl. low-nullifier non-inclusion proofs).
e_sign_forced  ForcedExitInputs      → Option L1Cosig
```

Each returns `Some` iff its validation predicate (§6) holds.

## §6 Validation predicates (skeleton)

Each `*_ok` is a named atomic predicate to expand one level deeper in v1. The predicate bodies below mirror `noir-projects/asserted_token_contract/src/validation.nr::validate_note` (sync-side, §11) and `yarn-project/end-to-end-oxide/src/tee/signer.ts::validateSpends` (TEE-side); the two are intended to be symmetric and any divergence is a bug worth flagging.

```text
EnclaveSpendValid s sp ≔
   addr_preimage_ok            sp.owner sp.preimage
 ∧ nsk_ok                      sp.nsk   sp.preimage          -- npk_m matches the master nullifier secret key
 ∧ ancestor_effects_proof_ok   sp.creation_effects sp.hints sp.op_anchor   -- check_ancestor_effects_hints
 ∧ siloed_unique_match         sp.creation_effects sp.spent_note           -- exactly one unique-note-hash match
 ∧ has_log sp.creation_effects "oxideTeeNotes"                ∧ silo(sp.spent_note) ∈ teeNotes
 ∧ has_log sp.creation_effects "oxideTeeRequiredNullifiers"   ∧ all reqNulls present in tx nullifiers
 ∧ has_log sp.creation_effects "oxideTeeMetadata"
 ∧ has_log sp.creation_effects "oxideTeeExitMessageHashes"    ∧ each exitHash ∈ tx.l2_to_l1_msgs
 ∧ teeMetadata.anchor   is_ancestor_of   sp.op_anchor
 ∧ verify_grumpkin_schnorr (teeMetadata.pkX, teeMetadata.pkY)
                            (poseidon2_serialize TeeSignedData{NOTE, …}) sp.note_sig
 ∧ enclave_pk_registered_at  teeMetadata.signer  sp.op_anchor.publicDataRoot
                                                                -- DESIGN.md:158 — membership proof of `approved_signers[signer]`
                                                                -- in publicDataTreeRoot of the *operation's* anchor block
                                                                -- (not the prior `metadata.anchor_block_hash`, and not the PXE head).
                                                                -- IMPLEMENTATION GAP: §12.S-1 — the impl reads at PXE head and
                                                                -- the TEE preflight skips the check entirely. Until S-1 closes,
                                                                -- this predicate (and its monotonicity along ⊑) is AXIOMATIC in
                                                                -- the Lean encoding — see `enclave_pk_registered_monotone`. The
                                                                -- safety theorem is conditional on the impl catching up to the
                                                                -- spec-correct check at the operation anchor.

-- An *operation context* `op` aggregates everything the TEE sees at sign-time:
--   op.inputs    : List SpendInputs    — input spends; each `in.creation_effects`
--                                        is the source tx that minted in.spent_note;
--                                        all share the operation anchor `op.anchor`
--                                        (so `in.op_anchor = op.anchor` for every in).
--   op.deposits  : List ClaimInputs    — deposits claimed in this operation
--   op.created   : List Note           — notes created by this operation
--   op.exits     : List ExitMsg        — L2→L1 exits this operation emits
--   op.anchor    : BlockHash           — the operation's anchor block hash
--                                        (one for the whole operation; pins the
--                                         L2 state the TEE commits to)
--   op.signer    : (Field × Field)     — this op's Grumpkin pubkey
--   op.exit_sig  : GrumpkinSig         — the EXIT-domain attestation
--
-- Per-spend fields keep their own `in.creation_effects` / `in.spent_note`
-- names so the per-spend and operation-level scopes never collide.
EnclaveExitValid s op exit ≔
   ∀ in ∈ op.inputs. EnclaveSpendValid s in
 ∧ Σ in ∈ op.inputs, in.amount  +  Σ d ∈ op.deposits, d.amount
   =  Σ c ∈ op.created, c.amount  +  exit.amount
 ∧ exit.message_hash = canonical_exit_hash(exit.recipient, exit.amount)
                                                                -- L2→L1 message-content hash; pinned by
                                                                -- `getWithdrawContentHash` / `computeL2ToL1MessageHash` (§11)
 ∧ verify_grumpkin_schnorr    (op.signer.pkX, op.signer.pkY)
                              (poseidon2_serialize TeeSignedData{
                                 EXIT,
                                 signedCommitment    = exit.message_hash,
                                 anchor_block_hash   = op.anchor,
                                 token_address       = s.portal.l2_bridge,
                                 required_nullifiers ⊇ {null(in) | in ∈ op.inputs}
                                                    ∪ {nullifier_for_l1_msg(d) | d ∈ op.deposits},
                                 tee_notes           ⊇ {silo(c) | c ∈ op.created},
                                 exit_message_hashes ⊇ {exit.message_hash}})
                              op.exit_sig
 ∧ enclave_pk_registered_at   op.signer  op.anchor.publicDataRoot
                                                                -- DESIGN.md:158, applied at the operation anchor
                                                                -- (same load-bearing check as EnclaveSpendValid)
-- Note: that `exit.message_hash ∈ <new tx>.l2_to_l1_msgs` is *not* enforced
-- here — the new tx's effects are not yet derived at sign time. The forward
-- binding is discharged at Step 2 by `EnclaveFinalValid.exit_message_in`
-- and, for downstream-spend safety, by the per-spend `has_log_exit_message_hashes`
-- atom inside `EnclaveSpendValid`.

EnclaveFinalValid s ctx ≔
   -- Effects of the burn tx are anchored under archive_root (committee-derived).
   ancestor_effects_proof_at_archive_ok ctx.exit_effects ctx.hints ctx.archive_root
 ∧ exit_message_in                      ctx.exit_effects ctx.exit_message_hash
 -- Step 1 enclave attestation (Grumpkin-Schnorr) is well-formed and chained:
 ∧ verify_grumpkin_schnorr   (ctx.exit_metadata.pkX, ctx.exit_metadata.pkY)
                             (poseidon2_serialize TeeSignedData{EXIT,
                                                                signedCommitment = ctx.exit_message_hash,
                                                                …})
                             ctx.exit_sig
 ∧ ctx.exit_metadata.anchor ∈ archive(ctx.archive_root)             -- step-1 anchor is in archive (Merkle proof)
 ∧ enclave_pk_registered_at  ctx.exit_metadata.signer
                             public_data_root_of(ctx.archive_root)  -- DESIGN.md:244 — step-1 enclave registered at archive_root
 -- L1 must see this archive as proven:
 ∧ ctx.archive_root  is proven           (i.e. checkpoint ≤ getProvenCheckpointNumber)
 -- Step 2 enclave attestation (Secp256k1 ECDSA on L1):
 ∧ verify_ecdsa  ctx.signer_addr  ExitFinalDigest(ctx.archive_root, withdrawalDigest, ctx.exit_message_hash)
                  ctx.ecdsa_sig
 ∧ ctx.signer_addr ∈ dom(s.tee_bindings)

EnclaveClaimValid s ci ≔
   merkle_in  message_hash(ci)  ci.anchor.l1l2root  ci.proof
 ∧ message_hash(ci) =
     L1ToL2Message(L1Actor(portal,chainId), L2Actor(l2Bridge,rollupVersion),
                   get_claim_content_hash(stealth_recipient_hash(ci.secret, ci.recipient,
                                                                  portal, chainId), ci.amount),
                   CONSTANT_SECRET_HASH, ci.leafIndex).hash()
 ∧ ci.required_nullifier = computeL1ToL2MessageNullifier(l2Bridge, message_hash(ci), CONSTANT_SECRET=0)
```

## §7 Legitimacy (inductive)

`Legit : GlobalState → Note → Prop` and `LegitExit : GlobalState → ExitMsg → Prop`.

A note `n` is `Legit s n` if either of two arms applies, both witnessed by an operation that produces `n` as one of its created notes:

- **(claim)** [base case — note is minted directly from a deposit, no input spends]
  ∃ `m ∈ s.l1_to_l2_msgs`, ∃ `secret`, with:
  - `m.amount = n.amount`                                                                 — 1-msg-1-note value match
  - `m.recipient_hash = stealth_recipient_hash(secret, n.owner, portal, chainId)`         — stealth-tag matches
  - `nullifier_for_l1_msg(m) ∈ s.nullifiers`                                              — deposit consumed exactly once
  - `n.signature` is the output of `e_sign_claim` whose `required_nullifiers ⊇ {nullifier_for_l1_msg(m)}` and whose enclosing operation has `tee_notes ∋ silo(n)`.

- **(spend)** [inductive step — at least one input note]
  ∃ ancestor state `s' ⊑ s` (§1), ∃ input notes `n₁..n_k` (k ≥ 1), ∃ deposit messages `D ⊆ s.l1_to_l2_msgs` (possibly empty), ∃ co-output notes `C` (possibly empty), ∃ exits `E` (possibly empty), with:
  - `∀ i. Legit s' nᵢ`                                                                    — every input is itself legit at s'
  - `Σ_i nᵢ.amount + Σ_{d ∈ D} d.amount  =  n.amount + Σ_{c ∈ C} c.amount + Σ_{e ∈ E} e.amount`   — conservation
  - `∀ i. null(nᵢ) ∈ s.nullifiers`                                                        — inputs are nullified at s
  - `∀ d ∈ D. nullifier_for_l1_msg(d) ∈ s.nullifiers`                                     — deposits are nullified at s
  - `n.signature` is the output of `e_sign_note` whose `required_nullifiers ⊇ {null(nᵢ) | i} ∪ {nullifier_for_l1_msg(d) | d ∈ D}` and whose enclosing operation has `tee_notes ∋ silo(n)`.

`LegitExit s e` is the analogous predicate for exits: ∃ ancestor `s' ⊑ s`, ∃ input notes `n₁..n_k` (k ≥ 1), all `Legit s'`, ∃ deposits `D ⊆ s.l1_to_l2_msgs` (possibly empty), ∃ co-output notes `C` (possibly empty) with `∀ c ∈ C. Legit s c`, with overall conservation `Σ_i nᵢ.amount + Σ_{d ∈ D} d.amount = e.amount + Σ_{c ∈ C} c.amount`, all input/deposit nullifiers in `s.nullifiers`, and `EnclaveExitValid s op e` for the enclosing operation `op`. `e.amount` and `e.recipient` match the exit-message preimage bound by `op.exit_sig` to `e.message_hash`.

Both arms are exercised by the current implementation: (claim) by `AssertedTokenContract::claim`, (spend) by `AssertedTokenContract::transfer` / `withdraw` (with `D = ∅`) and by multicalls combining `claim` with `transfer`/`withdraw` (with `D ≠ ∅`).

## §8 Safety theorem

The safety statement comes in two strengths. The numerical form is currently proved (`bridge_solvency` in `formal/Oxide/Oxide.lean`); the injection form is the design goal and the subject of `formal/TODO.md` Milestones A–H.

**Numerical form (proved, headline).** No money is created from nothing — total releases never exceed total deposits.

```text
Theorem (Bridge solvency, numerical form).
  ∀ trace τ. WellFormedTrace τ → τ.initial.portal.locked = 0 →
    actualReleased τ ≤ depositedSum τ.

  Corollary:
    state_after(τ).locked ≥ Σ deposits(τ) − Σ releases(τ) ≥ 0.
```

Trust footprint of the proved theorem: `propext` and `Quot.sound` only (Lean core).

**Injection form (design goal, work-in-progress).** No money is *diverted* — every release is rooted in a specific legitimate exit chain, and no two releases share input notes.

```text
Theorem (Bridge solvency, injection form).
  ∀ trace τ from initial state.
  ∀ release step in τ producing (recipient_i, amt_i)            -- T_l1withdraw, T_recover_msg, or T_recover_notes
    ∃ injection φ : releases(τ) → disjoint LegitExit chains
    such that φ(i).amount = amt_i ∧ φ(i).recipient = recipient_i.
```

The injection form implies the numerical form. The Lean staged conditional lemmas (`L5_l1withdraw_legit_exit`, `recover_msg_legitimacy`, `recover_notes_legitimacy`, `L6_partition_disjoint_inputs`) are designed to compose into this once `formal/TODO.md` Milestones A–H complete (per-trace operation-context recovery + pairwise distinctness).

**Liveness corollary (NOT proved by this spec).** Both safety strengths bound *over*-release. Neither bounds *under*-release. An adversary who can call `T_freeze` (e.g., compromised owner per §0, or governance-canonicalization swap per §0) locks all user funds into the recovery paths regardless of safety. For liveness — that every depositor with unspent legitimate notes retains an executable recovery path end-to-end — the production deployment must additionally:

- Ship a Noir circuit implementing `FORCED_EXIT_VERIFIER` (§0, §12.S-3); the spec assumes the circuit is installed but the proof does not verify the implementation.
- Maintain the "AssertedToken public surface is closed" invariant (§0, §12.P-1) so no L2-side write corrupts `approved_signers`.
- Close §12.S-1 / §12.S-2 so spend / forced-exit cosigs cannot accept retroactive registrations or wrong-anchor non-inclusion proofs.

Liveness is an independent property; under the §0 trust footprint it holds end-to-end, but `formal/Oxide/Oxide.lean` does not currently prove it.

## §9 Lemma decomposition

| #  | Lemma                                                                                                                                                       | Discharges                       |
|----|-------------------------------------------------------------------------------------------------------------------------------------------------------------|----------------------------------|
| L1a| `e_sign_claim s ci = Some _ ⇒ Legit s n_claim` (where `n_claim` is the note minted from `ci.l1_msg`)                                                        | (claim) base case                |
| L1b| `e_sign_note s op = Some _ ⇒ ∀ n ∈ op.created. Legit s n`, given `∀ in ∈ op.inputs. Legit s in.spent_note`                                                  | (spend) inductive step           |
| L2 | sync-side validation predicate (`validation.nr::validate_note`) ⇒ `Legit` (recipient without enclave roundtrip)                                              | recipient trust                  |
| L3 | a sig with `required_nullifiers = R` is unspendable until `R ⊆ s.nullifiers`                                                                                | cross-tx replay                  |
| L4 | `tee_notes` / `exit_message_hashes` ⇒ no intra-tx duplication of the signed binding set                                                                      | within-tx replay                 |
| L5 | `T_l1withdraw` succeeds with cosig over a *proven* archive ⇒ `LegitExit s e` (uses `EnclaveFinalValid`'s registry atom at archive_root + L1a/L1b inductively) | direct withdraw step             |
| L6 | `T_recover_msg` ∪ `T_recover_notes` partitions the post-freeze legitimate balance, with the frozen-nullifier mapping disjoint                                 | migration soundness              |
| L7 | every successful release `(recipient, amount)` is bounded by the sum of legit exit chains terminating at `recipient`                                          | per-user containment             |
| L8 | `withdrawals_spent` and `forced_exit_nullifiers_spent` are monotone; replay rejected                                                                          | direct                           |

Safety theorem (§8) follows from L5 + L6 + L7 + L8 by induction on trace length, with L1a/L1b–L4 used inside L5 and inside the message branch of L6.

## §10 Out of scope

- **Fee-juice manipulation** — kernel can set arbitrary `fee_payer` and impersonate `msg_sender` to FeeJuice. Real but orthogonal to bridge solvency.
- **Contract upgrade scheduling** — kernel can call `InstanceRegistry` as anyone. Mitigated at deployment by `AssertedToken.upgradeDelay = ∞`; assumed (§0).
- **AuthRegistry manipulation** — irrelevant: AssertedToken authorizes spends via NSK, not account-abstraction authwits.
- **Note-delivery liveness** — DESIGN §"big caveat" makes it explicit that AssertedToken notes have unconstrained delivery; we don't model availability.
- **KYC / Predicate hook** — black-boxed as an admission predicate on `T_deposit`; deposit caps (`Caps.sol`) are likewise outside the safety statement (they bound liveness, not solvency). The `IPredicate` is treated as a non-deterministic boolean; safety must hold for both true and false outcomes per call.
- **AA-compromised owners** — DESIGN §"Known limitations": balances owned by escrow contracts or AA-keyed users are out of the trust boundary.
- **TEE secret-key compromise by any means** — side-channel (Foreshadow / ÆPIC / SmashEx / Downfall family), supply-chain, microarchitectural, or physical key extraction reduces to "an unattested key signs as if it were attested" — i.e. a registry-honesty failure (§0, TEE security bullet (iii)). Compromised TEE keys can sign arbitrary `ExitFinalDigest` / `ForcedExitDigest`, draining the bridge against any adversary-controlled outbox message.
- **Owner-key compromise on `TEEPortal.sol`** — see §0. Solvency holds in the §8 sense even with a hostile owner (the owner cannot release funds without a valid TEE cosig and outbox membership), but a hostile owner can call `freeze()` unilaterally and lock all user funds; recovery then depends on `FORCED_EXIT_VERIFIER` being installed (§12.S-3) and on §12.S-1/S-2 being closed. The §8 liveness corollary explicitly excludes owner-compromise scenarios.
- **L1 governance / Registry compromise** — `REGISTRY.getCanonicalRollup()` is consulted by `T_freeze`'s permissionless arm. Governance capture (per `specs/19-governance.md`, 2/3 of ASSET) can swap canonicality and unlock the public freeze path; same downstream impact as owner-key compromise.
- **L1 reorgs deeper than finality** — all transitions assume L1 finality; reorgs deeper than the assumed depth (e.g. one PoS epoch) can re-order `addTee` and `withdraw` and similar inter-tx orderings.
- **Quantum adversaries** — Shor on Grumpkin / Secp256k1 voids A1g / A1e; out of model.
- **MAX_EXITS lift beyond 1** — §4 `WithdrawalDigest = sha256(txHash ‖ exitMessageHash)` collides for two equal `(recipient, amount)` exits in the same tx. Today MAX_EXITS = 1 (§12.F-1) prevents this; lifting requires a digest including `exitIndex`.

## §11 Implementation pinning (read against `mitch/formal-spec`)

Each entry cites the file(s) that pin the answer in the current tree.

**`silo(·)` formula; does the note hash include the enclave sig?**

```
inner_note_hash = poseidon2_with_separator(
  [amount, owner, BALANCES_STORAGE_SLOT(=3), randomness], DOM_SEP__NOTE_HASH)
siloed_note_hash = compute_siloed_note_hash(token_address, inner_note_hash)
unique_note_hash = compute_unique_note_hash(
  compute_note_hash_nonce(first_nullifier_in_tx, indexInTx), siloed_note_hash)
```

(`noir-projects/asserted_token_contract/src/asserted_note.nr:24-35`, mirrored in `yarn-project/end-to-end-oxide/src/tee/signer.ts:482-486`, where `BALANCES_STORAGE_SLOT = 3`.)

The `signature` field is part of the `AssertedNote` struct (so it is *delivered* with the note and re-checked on receive) but is **not** an input to `compute_note_hash`. Binding to the TEE attestation is enforced via the four DA logs (`oxideTeeNotes` / `oxideTeeRequiredNullifiers` / `oxideTeeMetadata` / `oxideTeeExitMessageHashes`) plus the L1 ECDSA cosig flow.

**Signed-preimage formulae.**

The implementation collapses the three Grumpkin-Schnorr signing patterns DESIGN names (claim attestation, transfer-note attestation, exit attestation) into one parametric Grumpkin-Schnorr preimage discriminated by a `domain` byte, and uses two on-L1 ECDSA digests for finalization (`yarn-project/end-to-end-oxide/src/tee/types.ts:64-86`, `yarn-project/end-to-end-oxide/src/tee/oxide/digest.ts`):

```
TeeSignedData.toFields() =
   [domain, anchorBlockHash, tokenAddress, signedCommitment]
  ‖ requiredNullifiers[10] ‖ committedSiloedNoteHashes[10] ‖ exitMessageHashes[1]
  -- consumed by Grumpkin-Schnorr-Poseidon2 (signer.ts:670-688; verify in
  --   noir-projects/asserted_token_contract/src/schnorr.nr:57-95).

WithdrawalDigest    = sha256( txHash ‖ exitMessageHash )                             -- signer.ts:752-755
ExitFinalDigest     = sha256( 0x02 ‖ archiveRoot ‖ WithdrawalDigest ‖ messageHash )  -- digest.ts:46-57
ForcedExitDigest    = sha256( 0x03 ‖ archiveRoot ‖ amount ‖ recipient
                              ‖ nullifier_0 ‖ … ‖ nullifier_9 )                       -- digest.ts:59-65
```

The L1 portal binds its own `ROLLUP_VERSION` / `$l2Bridge` at deployment, and rebuilds `messageHash` / `archiveRoot` from inputs (`TEEPortal.sol:280-296`). There is **no** `encConfig` (chain id, portal addr, etc.) embedded in the L1 final digest, and no L1-block-hash binding via EIP-2935 — the TEE is bound to its bridge by `BridgeContext` at construction (`signer.ts:115-122`), and L1 view of the rollup is bound through the proven archive root.

**Does the change note share `tee_notes` with the exit?**

Yes: a single `TokenOperation` produces one `TeeSignedData.toFields()` skeleton; per-note signatures fill `signedCommitment = siloed(change)` while per-exit signatures fill `signedCommitment = exitMessageHash`. The `committedSiloedNoteHashes[10]` field carries the change note's siloed hash, and `exitMessageHashes[1]` carries the exit. Both note and exit signatures sign the same fully-populated set (`signer.ts:584-697`).

**Log encoding for `requiredNullifiers`, `teeNotes`, `teeExits`, `teeMetadata`.**

DESIGN's four logs are emitted as **four separate private logs**, each tagged at `private_logs[i].fields[1]` with the constant tag (`noir-projects/asserted_token_contract/src/da.nr:17-33`, `yarn-project/end-to-end-oxide/src/tee/da_extractors.ts:9-13`):

```
oxideTeeNotes               -- [Field; MAX_EFFECTS=10]
oxideTeeRequiredNullifiers  -- [Field; MAX_EFFECTS=10]
oxideTeeMetadata            -- (pubKeyX, pubKeyY, anchorBlockHash)
oxideTeeExitMessageHashes   -- [Field; MAX_EXITS=1]
```

Sync-side and TEE-side both reject any tx that doesn't contain *exactly one* of each tag (`validation.nr::find_tagged_da_component`, `da_extractors.ts::findTaggedDaComponentIndex`). Required-nullifier inclusion in `tx.nullifiers` and exit-hash inclusion in `tx.l2_to_l1_msgs` are checked directly against the tx effects (`validation.nr:123-162`, `signer.ts:329-361`). The publishing path is `AssertedTokenContract.publish_da` (`main.nr:189-221`), called as a multicall sibling of `claim` / `withdraw` / `transfer`; `publish_da` is the only emitter of these tags.

**Definition of `nullifier_for_l1_msg`.**

`computeL1ToL2MessageNullifier(l2Bridge, messageHash, CONSTANT_SECRET = Fr.ZERO)` (`signer.ts:422`); pinned on the L1 side by `TEEPortal.sol::CONSTANT_SECRET_HASH = 0x1f8e…2250`.

**Stealth-address recipient-identity equivalence.**

```
recipientHash = sha256_to_field( DOMAIN_MAGIC[16] ‖ chainId(32) ‖ portal(32) ‖ stealth_tag(32) )
stealth_tag   = sha256_to_field( secret(32) ‖ recipient(32) )
DOMAIN_MAGIC  = "OXIDE_BRIDGE_V1\0"
```

(`noir-projects/asserted_token_contract/src/content_hash.nr:97-133`, mirrored in `yarn-project/end-to-end-oxide/src/tee/oxide/content_hash.ts:45-65`.)

A recipient is identified by the pair `(secret, recipient_addr)`; two deposits with the same address but different secrets are distinct claims. L7's per-user containment quotients on `recipient_addr`; the `secret` is recipient-only knowledge.

**`archive_proven` predicate; freeze interaction.**

Checkpoint-grained, enforced **explicitly** by `TEEPortal.sol::withdraw`: `_checkpointNumber ≤ ROLLUP.getProvenCheckpointNumber()` and `archiveRoot = ROLLUP.archiveAt(_checkpointNumber) ≠ 0` (`TEEPortal.sol:282-285`). `IOutbox.consume` is also gated on the epoch root being committed by the rollup, which only happens once the epoch is proven — the in-portal check fails earlier and more explicitly, but the outbox is the redundant source of truth.

**Freeze: implemented.** `TEEPortal.sol::freeze` (line 301) snapshots `(checkpointNumber, epochNumber, archiveRoot, epochOutHash)` into `$freeze*` and disables `deposit` / `withdraw`. Anyone may call once the rollup is no longer canonical (`REGISTRY.getCanonicalRollup() ≠ ROLLUP`); the owner may call unconditionally. Recovery is split between `withdrawPendingMessage` (line 373; outbox + frozen path against the freeze epoch) and `withdrawFrozenNotes` (line 331; `FORCED_EXIT_VERIFIER` Noir proof + `forced_exit_nullifiers_spent` replay set). §5's `T_freeze`, `T_recover_msg`, `T_recover_notes` and §9 L6 are now executable obligations rather than aspirational placeholders.

**`EnclaveClaimValid` checks beyond the membership proof.**

`TeeSigner.validateDeposits` (`signer.ts:371-429`) requires:

- the inbox sibling path has length `L1_TO_L2_MSG_TREE_HEIGHT`;
- `messageHash` recomputed by the TEE from `(secret, recipient, portal, chainId, amount, leafIndex)` via `getClaimContentHash(stealth_recipient_hash(...), amount)` and the `L1ToL2Message` constructor — caller cannot point at an unrelated inbox leaf;
- inbox membership against `operation.anchorBlockHeader.state.l1ToL2MessageTree.root`;
- `messageNullifier = computeL1ToL2MessageNullifier(l2Bridge, messageHash, CONSTANT_SECRET=Fr.ZERO)` is folded into `requiredNullifiers` so the spend-side `validateRequiredNullifiers` invariant binds the signature to the consumed deposit.

There is currently no L2 `consume_l1_to_l2_message`-equivalent preflight on the TEE side comparable to the prior code's "best-effort `hasNullifier`" check; the tx that spends the claim note will fail to land if the message is not consumable.

## §12 Implementation deviations from DESIGN

The POC simplifies several pieces of DESIGN. Each entry below is one of three kinds:

- **(S) soundness gap** — the implementation accepts something the spec rejects, or fails to enforce a check the spec requires. Real bug; must close.
- **(F) feature gap** — the implementation supports a strict subset of what DESIGN allows. Benign for safety as long as the cap is enforced (and it is).
- **(P) production-only TODO** — a test-time entry point that must be removed before mainnet. For the proof, treat as adversarial input until removed.

The list of true deviations is short: most v0 entries dissolved on close re-reading of DESIGN.

### S-1. PXE-head signer-registry read instead of operation-anchor Merkle proof

DESIGN.md:158 specifies *"a membership proof `noteSignerPublicKey` → `publicDataTreeRoot` → current `anchorBlockHash`"* — the registry is checked at the **operation's anchor** (the spend's `op_anchor`), via a Merkle proof against `BlockHeader.state.partial.publicDataTree.root` of that anchor.

The implementation today checks at the PXE head, not the operation's anchor:

- `TeeSigner.validateSpends` (`signer.ts:508`) and `signExitFinalization` (`signer.ts:732`) carry `TODO: validate that the signer is registered on L1` and skip the check entirely.
- `validation.nr::validate_signer_registration` (`validation.nr:166-172`) reads via `UtilityContext::new()` (= PXE head), not via a Merkle proof at `operation.anchor_block_hash`.

Why this is a soundness gap: the user-supplied `op_anchor` pins the network state the spend commits to. The PXE head is *forward of* `op_anchor`, so a signer added between `op_anchor` and PXE head passes the PXE-head check but fails the spec-correct check. The implementation can therefore accept retroactive signer registrations.

Fix: the TEE verifies a Merkle proof of `approved_signers[poseidon2_hash([pkX, pkY])] = true` against `operation.anchorBlockHeader.state.partial.publicDataTree.root`. The anchor block header is already in hand. No new infrastructure — same archive-bound public-data lookup mechanism Aztec uses elsewhere.

Sync-side (`validation.nr`) is a recipient sanity check; reading at PXE head there is acceptable (it's a heuristic — the TEE re-checks at the actual spend anchor before signing).

§6's `enclave_pk_registered_at sp.op_anchor.publicDataRoot` is the spec target. Closing this gap is the single highest-leverage code change for the proof — once it lands, §9 L1's structural induction has all its predicates discharged.

### P-1. `add_approved_signer_unchecked` test escape (must be removed)

`AssertedTokenContract::add_approved_signer_unchecked` (`main.nr:58-61`) lets any caller write `true` into `approved_signers` without going through L1 → L2 registration. Tagged in-source: `TODO(oxide/registry): remove once all tests use the L1 -> L2 registration path.`

DESIGN has no such entry point. For the proof, we assume it is removed before mainnet; until then, the sync-side proof should treat this entry as adversarial input (i.e. `approved_signers ⊋ L1-registered enclaves` is possible in dev-tree state). Production registration must flow through `consume_signer_registration` (`main.nr:73-91`), which is bound to the L1 inbox content hash.

### S-2. Forced-exit non-inclusion bound to operation anchor, not frozen archive

DESIGN §`withdrawFrozenNotes` (line 343-347) requires the Noir proof to show that *"those notes were not already nullified in the frozen archive"* — i.e. non-inclusion is verified at the **frozen archive's** nullifier tree root.

The TEE's preflight in `signForcedExitFinalization` (`signer.ts:801-805`) checks non-inclusion against `operation.anchorBlockHeader.state.partial.nullifierTree.root`, not against `freeze.archive_root`'s nullifier tree. The two are equal only when the caller picks `operation.anchor = freeze.archive_root`. If `operation.anchor` is a strict ancestor, a nullifier already present in the frozen archive (e.g. from a pre-freeze L2 withdrawal whose `T_recover_msg` path is the correct recovery) can pass the preflight and earn a TEE cosig.

The Noir verifier ultimately constrains non-inclusion at `archiveRoot` (in publicInputs[0]), so a bad cosig is rejected on-chain. But the spec requires the binding explicitly: §6's `EnclaveForcedExitValid` must enforce `operation.anchor = freeze.archive_root`. Otherwise L6's cross-path disjointness argument doesn't go through against this code path.

Fix: assert `(await operation.anchorBlockHeader.hash()).equals(input.archiveRoot)` (or its block-hash equivalent) in `signForcedExitFinalization`. One line.

### F-1. `MAX_EXITS = 1`

Each TEE-attested operation may emit at most one L2→L1 exit (`da.nr:15`, `types.ts:42`). DESIGN allows multiple. §4's `exit_message_hashes : [Field; 1]` and §5's `T_l1withdraw` apply per-exit, so the cap is benign for safety as long as it's enforced — and it is, on both sides. A future lift increments the array bound.

### F-2. No multi-token bundling

Comment at `signer.ts:626-628` notes future work: `do multiple token address operations in one go, running the tee once per tx`. `tee_notes` is therefore the siloed-note-hash set of one token, not the union DESIGN §Transfer permits across tokens. Per-token soundness is unchanged; only batching is missing.

### S-3. `FORCED_EXIT_VERIFIER` is a mock; the in-spec Noir circuit does not exist in-tree

`TEEPortal.sol::withdrawFrozenNotes` (line 360) calls `FORCED_EXIT_VERIFIER.verify(_proof, publicInputs)` against an `IVerifier`-typed address (line 73). `l1-contracts/src/oxide/mocks/` ships only a mock; the production Noir circuit defining the public-input semantics of §6 `EnclaveForcedExitValid` (note-tree membership, frozen-archive nullifier-tree non-inclusion, conservation, recipient binding) is **not in this tree**.

The Lean encoding's `forced_exit_verifier_sound` is therefore an axiom describing the contract that the eventual circuit MUST satisfy (`formal/Oxide/Oxide.lean` "Stop point 6"). Until the circuit ships and the deployed `FORCED_EXIT_VERIFIER` address is repointed to it, the safety theorem is conditional on circuit installation, and the §8 liveness corollary fails (no recovery path exists for users without a pre-freeze L2 withdrawal).

Combined with §12.S-2: even with the spec-correct `withdrawFrozenNotes` Noir circuit installed, the TEE's preflight in `signForcedExitFinalization` reads non-inclusion at the operation anchor instead of the frozen archive. Both must close for `T_recover_notes` to be sound *and* live.

Fix: implement the Noir circuit per `EnclaveForcedExitValid`'s contract; deploy and re-point `FORCED_EXIT_VERIFIER`.

### Resolved (no longer a deviation)

- ~~**`TEEPortal.addTee` is owner-only with no on-chain attestation gate.**~~ DESIGN §Setup line 91 explicitly puts the L1 registration mechanism out of scope ("periphery"). Already covered by §0's "correctness of the L1 enclave-registration mechanism" assumption. The L1→L2 propagation is now bound by the inbox content hash, so the L2 mirror is at least as restricted as the L1 registry.
- ~~**Caller-supplied `note.randomness`.**~~ DESIGN line 199-201 explicitly describes this design: *"a randomness seed capsule hashed together with the side effect counter of the note. As long as we add operations at the **end** in our second simulation, the randomness should match."* The implementation matches DESIGN. Note-hash uniqueness is enforced by `compute_unique_note_hash` (committee-side, via tx-derived nonce), so prover-chosen seeds cannot collide observable note identities. Not a deviation.

---

**Next step.** Of the remaining items, **S-1** unblocks the core proof: §9 L1 (and downstream §9 L5) discharge cleanly once `enclave_pk_registered_at` is enforced at the operation anchor. **S-2** is a one-line patch in `signForcedExitFinalization` that closes the §9 L6 cross-path disjointness obligation against the actual code. **P-1** is a delete. **F-1** and **F-2** are roadmap, not blockers.

Recommend: close S-1 first (highest-leverage), then S-2 (smallest patch, closes L6), then expand §6 atoms in `formal/Oxide/Oxide.lean` and discharge L1 inductively.
