# Oxide Formal Specification (v0)

> First-pass formalization target for Lean. Mechanical translation of `DESIGN.md` into a state-transition system with named predicates; predicate bodies are intentionally one level shy of fully expanded (marked `*_ok`) so we can align on shape before committing to detail. See §11 for what to fill in next.

## §0 Statement of intent

We prove: **even when the adversary has full control over the private-kernel circuits, the Oxide L1 bridge is solvent.** Concretely, no `T_l1withdraw` releases value beyond a chain of legitimate, non-double-spent operations rooted in honest L1 deposits.

What we *assume* (out of proof scope):

- soundness of cryptographic primitives — signatures, hashes, Merkle membership;
- correctness of committee-enforced derivations: AVM execution, `kpi → tx_effects`, tree insertion rules, block/checkpoint/epoch building;
- TEE attestation (AWS Nitro PCR0 binding) — every registered enclave key actually executes the spec'd enclave code;
- `AssertedToken.upgradeDelay = ∞`, and AssertedToken has no public surface beyond the bridge interface;
- correctness of the L2 enclave-registration mechanism that populates `enclave_pks` in the public-data tree.

## §1 State

```text
PortalState                                          -- on-L1 portal contract storage
  locked              : Nat                          -- total tokens currently held by the bridge (Σ deposits − Σ releases)
  consumed            : Set (TxHash × MsgHash)       -- replay set: (l2-tx, l2→l1-msg) pairs already used in T_l1withdraw
  enclave_pks_known   : Set PubKey                   -- L1 registry of approved enclave signing keys
  rollup_version      : Nat                          -- rollup version this portal is bound to (migration boundary)
  freeze              : Option FrozenSnapshot        -- None in normal op; Some(snap) once frozen for migration (irreversible)
  frozen_nullifiers   : Set Nullifier                -- nullifiers spent via T_recover_notes (extends the frozen archive's null set)

L2Trusted                                            -- the committee-guaranteed slice
  l1_to_l2_msgs       : Set L1L2Msg                 -- writable only from L1
  public_data         : Map Slot Field              -- writable only via public AVM
  archive             : List BlockHeader            -- committee-built
  proven_archive      : Set Root                    -- proven subset of archive
  nullifiers          : Set Nullifier               -- write-anywhere; dedup'd
  tx_effects          : Map TxHash TxEffects        -- derived from kpi

GlobalState ≔ (PortalState, L2Trusted)
```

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
verify_sig : PubKey → Hash → Sig → Prop
hash       : Bytes → Hash
merkle_in  : Field → Root → Path → Prop
```

Axioms:

- (A1) `verify_sig pk m σ ↔ ∃ sk, derive(sk) = pk ∧ sign(sk, m) = σ`
- (A2) `hash` is collision-free
- (A3) `merkle_in e r π → e ∈ leaves(r)`
- (A4) once `r ∈ archive_t` and `merkle_in e r π`, the proof persists for all `t' ≥ t` (archive monotonicity)

## §4 Cryptographic objects

```text
NoteSig   { anchor, token, silo_hash, req_nulls, tee_notes,            signer, σ }
ExitSig   { anchor, token, msg_hash,  req_nulls, tee_notes, tee_exits, signer, σ }
L1Cosig   { tx_hash, msg_hash, archive,                                signer, σ }

Note      { amount, owner, rand, carries : NoteSig }
```

A `Sig` validates iff `verify_sig signer (digest_of fields) σ`.

## §5 Honest transitions

L1-side, observable to the proof:

```text
-- user locks `Amount` of token on L1 and emits an L1L2Msg with `RecipientHash`
-- (which hides the L2 recipient); gated by the Predicate KYC check
T_deposit         PortalState × Amount × RecipientHash × KycToken              → PortalState

-- user releases funds on L1 by presenting (a) the L2→L1 exit message,
-- (b) a TEE co-signature, (c) outbox membership proof, (d) proof that the
-- cosig's archive root is in `proven_archive`. Updates `consumed` and
-- decrements `locked`. Disabled once `freeze` is Some.
T_l1withdraw      PortalState × ExitMsg × L1Cosig × OutboxProof × ProvenProof  → PortalState

-- emergency / migration action: writes `FrozenSnapshot` into `freeze` and
-- disables the normal withdraw path. Irreversible.
T_freeze          PortalState × FrozenSnapshot                                 → PortalState

-- post-freeze recovery for L2 withdrawals already initiated before the freeze.
-- `FrozenProof` re-checks the message against the frozen-epoch out hash if the
-- message lies in the freeze epoch; earlier epochs need only the live outbox proof.
T_recover_msg     PortalState × ExitMsg × OutboxProof × FrozenProof            → PortalState

-- post-freeze recovery for users who never initiated an L2 withdrawal: a Noir
-- proof shows the user owned unspent notes in the frozen archive summing to
-- `Amount`. The provided nullifiers are checked against (and added to)
-- `frozen_nullifiers` for replay protection.
T_recover_notes   PortalState × NoirProof × Set Nullifier × Recipient × Amount → PortalState

-- adds a new enclave public key to `enclave_pks_known`. Validity of
-- `RegistrationProof` is delegated to a separate periphery contract
-- (DESIGN §Setup — out of scope here).
T_register_pk     PortalState × PubKey × RegistrationProof                     → PortalState
```

**Type glossary.**

- `Amount : Nat` — token amount being deposited or withdrawn.
- `RecipientHash : Hash` — `H(DOMAIN ‖ chainId ‖ portal ‖ H(secret ‖ recipient))`; commits to an L2 recipient while hiding it from L1 observers (DESIGN §Deposit).
- `KycToken` — opaque admission proof produced by the Predicate KYC contract; black-boxed (§10).
- `ExitMsg : { amount, recipient, … }` — L2→L1 message produced by AssertedToken during withdrawal step-1.
- `L1Cosig : { tx_hash, msg_hash, archive, signer, σ }` — TEE-produced co-signature over the burn tx and an archive root (§4).
- `OutboxProof` — Merkle proof that `ExitMsg` is a leaf of the L2 rollup outbox at its epoch.
- `ProvenProof` — evidence that `L1Cosig.archive ∈ proven_archive`, i.e. the cosig's anchor is in a proven L2 checkpoint (precise epoch- vs checkpoint-grain TBD §11).
- `FrozenSnapshot : { lastProvenCheckpoint, epoch, archiveRoot, outHash }` — the four pieces captured at freeze time (DESIGN §Forced Rollup Migration).
- `FrozenProof` — Merkle proof against `FrozenSnapshot.outHash`, used only when the recovered message sits in the freeze epoch.
- `NoirProof` — ZK proof with public inputs `(archiveRoot, amount, recipient, nullifier_0..n)` showing ownership of unspent notes in the frozen archive (DESIGN §`withdrawFrozenNotes`).
- `RegistrationProof` — opaque proof the periphery registry contract requires (e.g. AWS Nitro attestation + multisig delay); intentionally out of scope.

L2-side, opaque to L1 except via `archive` / `public_data` reads:

```text
-- one block of effects from an adversarial kpi (§2): updates `tx_effects`,
-- `nullifiers`, and (for honest public calls) `public_data`. Adversarial only
-- in what kpi is chosen — the derivation kpi → effects is committee-enforced.
T_block_step      L2Trusted × kpi      → L2Trusted

-- committee consumes a deposit's L1L2Msg into the trusted message tree;
-- triggered by an L1-side T_deposit having occurred earlier
T_l1_to_l2        L2Trusted × L1L2Msg  → L2Trusted
```

Enclave functions (pure, stateless — no state, no I/O beyond their inputs):

```text
-- signs a fresh "claim" note backed by an unconsumed L1 deposit (§ deposit case of `Legit`)
e_sign_claim   ClaimInputs            → Option NoteSig

-- signs a transferred note: validates each input note's existing sig, conserves
-- value, and binds the new note to req_nulls + tee_notes
e_sign_note    SpendInputs × OutNote  → Option NoteSig

-- like e_sign_note but produces (i) an exit signature for the L2→L1 message and
-- (ii) an optional change-note signature
e_sign_exit    SpendInputs × ExitMsg  → Option (Option NoteSig × ExitSig)

-- step-2 of withdrawal: once the burn tx is included and proven, produces the
-- L1 co-signature over (tx_hash, msg_hash, archive)
e_sign_final   FinalInputs            → Option L1Cosig
```

Each returns `Some` iff its validation predicate (§6) holds.

## §6 Validation predicates (skeleton)

Each `*_ok` is a named atomic predicate to expand one level deeper in v1.

```text
EnclaveSpendValid s sp ≔
   addr_preimage_ok sp.addr sp.preimage
 ∧ nsk_ok           sp.nsk  sp.preimage
 ∧ tx_effects_ancestor_proof_ok sp.effects sp.anchor s.archive
 ∧ silo_unique_match            sp.effects sp.spent_note
 ∧ effects_have_log sp.effects "teeNotes"            ∧ silo(sp.spent_note) ∈ teeNotes
 ∧ effects_have_log sp.effects "requiredNullifiers"
 ∧ effects_have_log sp.effects "teeMetadata"
 ∧ teeMetadata.anchor is_ancestor sp.anchor
 ∧ verify_sig teeMetadata.signer (digest sp.spent_note) sp.spent_note.σ
 ∧ teeMetadata.signer ∈ enclave_pks_at(s.public_data, sp.anchor)

EnclaveExitValid s sp exit ≔
   ∀ in ∈ sp.inputs. EnclaveSpendValid s in
 ∧ Σ in.amount = exit.amount + change_amount(sp)
 ∧ exit_msg_hash_matches exit sp.exit_params

EnclaveFinalValid s ctx ≔
   tx_effects_ancestor_proof_ok ctx.exit_effects ctx.archive
 ∧ exit_signature_chain_ok      ctx.exit_sig    ctx.archive
 ∧ ctx.exit_sig.signer ∈ enclave_pks_at(s.public_data, ctx.archive)
 ∧ exit_msg_appears_in          ctx.exit_effects

EnclaveClaimValid s ci ≔
   merkle_in (msg_content_hash(ci.secret, ci.recipient, ci.amount))
             ci.anchor.l1l2root ci.proof
 ∧ ci.req_nulls = { nullifier_for_l1_msg(ci) }
```

## §7 Legitimacy (inductive)

`Legit : GlobalState → Note → Prop` and `LegitExit : GlobalState → ExitMsg → Prop`.

`Legit s n` if either:

- **(deposit)** ∃ `m ∈ s.l1_to_l2_msgs`, `m.amount = n.amount`, `m.recipient_hash = H(secret, n.owner)`, `nullifier_for_l1_msg(m) ∈ s.nullifiers`, and `n.carries` is the output of `e_sign_claim` with `req_nulls ⊇ {nullifier_for_l1_msg(m)}`;
- **(transfer)** ∃ ancestor state `s' ⊑ s`, ∃ notes `n₁..n_k`, with `∀i. Legit s' nᵢ`, `Σ nᵢ.amount = n.amount`, `∀i. null(nᵢ) ∈ s.nullifiers`, and `n.carries` produced by `e_sign_note` whose `req_nulls ⊇ {null(nᵢ)}` and `tee_notes ∋ silo(n)`.

`LegitExit s e` similarly: ∃ ancestor `s' ⊑ s`, input notes all `Legit s'`, an optional `Legit` change note, conserving sums, `e.amount` and `e.recipient` matching the `e_sign_exit` output bound to `e`.

## §8 Safety theorem

```text
Theorem (Bridge solvency).
  ∀ trace τ from initial state.
  ∀ withdrawal step in τ producing release (addr_i, amt_i):
    ∃ injection φ : withdrawals(τ) → disjoint LegitExit chains
    such that φ(i).amount = amt_i ∧ φ(i).recipient = addr_i.

  Corollary:
    state_after(τ).locked ≥ Σ deposits(τ) − Σ releases(τ) ≥ 0.
```

## §9 Lemma decomposition

| #  | Lemma                                                                                                                          | Discharges            |
|----|--------------------------------------------------------------------------------------------------------------------------------|-----------------------|
| L1 | `e_sign_note s sp = Some _ ⇒ Legit s sp.spent_note`                                                                           | inductive note step   |
| L2 | sync-side validation predicate ⇒ `Legit` (client without enclave call)                                                         | recipient trust       |
| L3 | a sig with `req_nulls = R` is unspendable until `R ⊆ s.nullifiers`                                                             | cross-tx replay       |
| L4 | `tee_notes` / `tee_exits` ⇒ no intra-tx duplication of the signed binding set                                                  | within-tx replay      |
| L5 | `T_l1withdraw` succeeds with cosig over proven archive ⇒ `LegitExit s e`                                                       | direct withdraw step  |
| L6 | `T_recover_msg` ∪ `T_recover_notes` partitions the post-freeze legitimate balance, with the frozen-nullifier mapping disjoint  | migration soundness   |
| L7 | every successful release `(addr, amt)` is bounded by the sum of legit exit chains terminating at `addr`                        | per-user containment  |
| L8 | `consumed` and `frozen_nullifiers` are monotone; replay rejected                                                               | direct                |

Safety theorem (§8) follows from L5 + L7 + L8 by induction on trace length, with L1–L4 used inside L5 to discharge `LegitExit`, and L6 covering the post-freeze branch.

## §10 Out of scope

- **Fee-juice manipulation** — kernel can set arbitrary `fee_payer` and impersonate `msg_sender` to FeeJuice. Real but orthogonal to bridge solvency.
- **Contract upgrade scheduling** — kernel can call `InstanceRegistry` as anyone. Mitigated at deployment by `AssertedToken.upgradeDelay = ∞`; assumed (§0).
- **AuthRegistry manipulation** — irrelevant: AssertedToken authorizes spends via NSK, not account-abstraction authwits.
- **Note-delivery liveness** — DESIGN §"big caveat" makes it explicit that AssertedToken notes have unconstrained delivery; we don't model availability.
- **KYC / Predicate hook** — black-boxed as an admission predicate on `T_deposit`.
- **AA-compromised owners** — DESIGN §"Known limitations": balances owned by escrow contracts or AA-keyed users are out of the trust boundary.

## §11 Resolution of v0 holes (read from `lh/deposit-withdraw`)

Each entry cites the file(s) that pin the answer. Where the implementation diverges from `DESIGN.md`, the spec-level implication is tracked in §12.

**`silo(·)` formula; does the note hash include the enclave sig?**

`silo(·) = siloNoteHash(contract, rawNoteHash(note))` from Aztec stdlib, with
`rawNoteHash(note) = sha256ToField([owner_be32, amount_be32, randomness_be32])` — a Phase-5 stub; the final formula will move into the `uint-note` aztec-nr crate (`packages/tee/src/note.ts:41-47, 56-61`). Unique-siloed form: `computeUniqueNoteHash(computeNoteHashNonce(firstNullifier, indexInTx), siloed)`.

The note hash does **not** include the enclave signature. Binding to the TEE attestation is enforced via the `OxideBinding` public log (one per tx) plus the L1 cosig flow, not by stuffing the sig into the note.

**`digest(·)` formulae.**

Three flavours (`packages/tee/src/digest.ts:113-148`):

```
DepositDigest         = sha256( l2BlockHash ‖ enc(reqNulls) ‖ enc(validNotes) ‖ encConfig )
WithdrawalInitDigest  = sha256( l2BlockHash ‖ enc(reqNulls) ‖ enc(validNotes)
                              ‖ encExits   ‖ encConfig )
WithdrawalFinalDigest = sha256( initDigest ‖ u256be(l1Block#) ‖ l1BlockHash ‖ msgHash
                              ‖ u256be(epoch) ‖ u256be(leafIdx) ‖ encConfig )
```

with `enc(list)   = u32be(len) ‖ each_32B_field`,
     `encExits   = u32be(len) ‖ each_32B_buffer`,
     `encConfig  = l2Bridge(32) ‖ tokenAddress(20) ‖ l1Portal(20) ‖ chainId(u256) ‖ rollupVersion(u256)`.

The Portal rebuilds `encConfig` inline from its own immutables and storage so a TEE configured against another network produces a digest the Portal cannot reproduce (`Portal.sol:280-305`).

**Does the change note share `tee_notes` with the exit?**

They live in **separate fields of the same digest**: `validNotes` (the change note's siloed hash, if any) and `validExits` (the exit message hash). One `WithdrawalInitDigest` covers both (`packages/tee/src/phases/afternoon.ts:78-101`).

**Log-selector encoding for `requiredNullifiers`, `teeNotes`, `teeExits`, `teeMetadata`.**

The implementation collapses all four into a single tagged public log:

```
event OxideBinding { notes_hash: Field, exits_hash: Field }     // selector 0x4c971d90
```

(`packages/l2-contracts/oxide_bridge_contract/src/main.nr:36-40`, decoded in `packages/tee/src/adapters/oxide_binding_log.ts`). The tag at `fields[0]` is `computeLogTag(selector, EVENT_LOG_TAG)`; struct payload follows in `fields[1..]`.

Inside that one log:

- `notes_hash = sha256ToField([siloed_note_i.toBuffer() ∀ i])` — the DESIGN's `teeNotes`
- `exits_hash = sha256ToField([exit_msg_hash_i ∀ i])`         — the DESIGN's `teeExits`

The other two DESIGN logs are not emitted as logs at all:

- `requiredNullifiers` is checked at evening time directly against `txEffect.nullifiers` (`packages/tee/src/phases/evening.ts:118-132`).
- `teeMetadata` (signer, anchor) is round-tripped as evening input and validated against the L1 `TeeRegistry` via ECDSA recovery (`evening.ts:188-204`).

The bridge guards the log via `_yeet`, which is `#[only_self]` (`main.nr:149-153`), so the kernel cannot fabricate an `OxideBinding` from outside `claim` / `withdraw`.

Evening additionally requires **exactly one** binding per tx (`evening.ts:165-186`).

**Definition of `nullifier_for_l1_msg`.**

`computeL1ToL2MessageNullifier(l2Bridge, messageHash, CONSTANT_SECRET)` from `@aztec/stdlib/hash`, with `CONSTANT_SECRET = Fr.ZERO` and `messageHash = L1ToL2Message(L1Actor(portal, chainId), L2Actor(bridge, rollupVersion), content, secretHash, leafIndex).hash()` (`packages/tee/src/phases/breakfast.ts:66-85, 128-132`). Treated as opaque from the proof's perspective, pinned to Aztec-protocol behavior.

The `secretHash = computeSecretHash(0)` value is also pinned by an L1-side constant: `Portal.sol::CONSTANT_SECRET_HASH = 0x1f8e…2250`.

**Stealth-address recipient-identity equivalence.**

```
recipientHash = sha256ToField( DOMAIN_MAGIC[16] ‖ chainId(32) ‖ portal(32) ‖ tag(32) )
tag           = sha256ToField( secret(32) ‖ recipient(32) )
DOMAIN_MAGIC  = "OXIDE_BRIDGE_V1\0"
```

(`packages/l2-contracts/oxide_bridge_contract/src/content_hash.nr:74-110`, mirrored in `packages/tee/src/content_hash.ts:48-68`.)

So a recipient is identified by the pair `(secret, address)`. Two deposits with the same address but different secrets are distinct claims. L7's per-user containment quotients on `address`; the `secret` is recipient-only knowledge.

**`archive_proven` predicate; freeze interaction.**

Epoch-grained, **enforced by `IOutbox.consume`**: the Aztec rollup outbox accepts `(epoch, leafIndex, path)` only after that epoch's tree root is committed by the rollup (which happens after the epoch is proven) (`packages/l1-contracts/src/Portal.sol:223-252`). The TEE's final digest separately binds `l1BlockHash` looked up via the EIP-2935 history predeploy at `l1BlockNumber` (`Portal.sol:280-320`), pinning the L1 view at signing time.

**Freeze: not implemented.** No `freeze`, `withdrawPendingMessage`, or `withdrawFrozenNotes` in `Portal.sol`. (The codebase's `freezeFinalized()` is a TEE-side L1-snapshot pin, unrelated.) §5's `T_freeze`, `T_recover_msg`, `T_recover_notes` and L6 are aspirational — see §12.

**`EnclaveClaimValid` checks beyond the membership proof.**

`runBreakfast` (`packages/tee/src/phases/breakfast.ts:107-176`) requires:

- `inboxSiblingPath.length == INBOX_TREE_HEIGHT` (=10);
- inbox membership at the L1 **finalized** snapshot (`l1Client.freezeFinalized()`), reducing `(messageHash, siblingPath, subtreeIndex)` to `Inbox.getRoot(checkpointNumber)` with `checkpointNumber = 1 + leafIndex / 2^h` and `subtreeIndex = leafIndex mod 2^h`;
- `messageHash` recomputed by the TEE from `(secret, recipient, portal, chainId, amount, leafIndex)` via `buildClaimMessage`, so the caller cannot point at an unrelated inbox leaf;
- `messageNullifier` derived as above and a best-effort `l2Client.hasNullifier(messageNullifier)` reject (anti-replay preflight, not load-bearing for safety);
- the resulting note's siloed hash is bound into the deposit digest signed over `(l2BlockHash, [messageNullifier], [siloedNoteHash], config)`.

## §12 Implementation deviations from DESIGN

The POC simplifies several pieces of DESIGN. Each is a place where the proof either has nothing to bite into yet, or proves something narrower than DESIGN intends:

1. **No L2 transfer flow.** `OxideBridge` exposes `claim` and `withdraw` only; DESIGN's transfer is absent (`packages/l2-contracts/oxide_bridge_contract/src/main.nr`). `Legit` reduces to its **deposit** case for now; the `(transfer)` arm is unused.
2. **Afternoon trusts input notes blindly.** TODO at `packages/tee/src/phases/afternoon.ts:49-61` flags that `notesToExit`, `changeNote`, and `nskM` are not yet validated against prior attestations; today the TEE will sign over a withdrawal that spends fabricated note preimages. **§9 L1 is therefore not yet provable** against this code — `EnclaveSpendValid` is not built on the spend side.
3. **One log replaces four.** As above. §6's `EnclaveSpendValid` skeleton should be rewritten against the `OxideBinding(notes_hash, exits_hash)` representation plus direct `txEffect.nullifiers` membership for `requiredNullifiers`.
4. **No forced-migration logic.** No freeze, no recovery in `Portal.sol`. `T_freeze`, `T_recover_msg`, `T_recover_notes`, `frozen_nullifiers`, and lemma L6 are aspirational; remove from v1 if the migration story stays out of POC scope.
5. **Digest-level replay protection at the Portal.** `Portal.$isWithdrawalSpent[withdrawalDigest]` (`Portal.sol:81, 234-235`) bins replay at the afternoon-digest grain *in addition to* the outbox's per-leaf dedupe. Strengthens L8 — should appear in `PortalState` as a second replay set distinct from `consumed`.
6. **Strictness flags.** `txNullifiersPresent` / `txNotesPresent` are flag-gated (`packages/tee/src/phases/evening.ts:26-35`) because the note-randomness workstream isn't complete. With strictness off, the per-tx binding §6 relies on is downgraded to a warning. Spec assumes strictness ON.
7. **Caller-supplied `noteRandomness`.** `BreakfastInput.noteRandomness` is taken from the caller (`breakfast.ts:36`); `silo(·)` is therefore not yet a function of public inputs alone. Final derivation lives in the parallel `uint-note` workstream.
8. **`TeeRegistry` is owner-mutable.** `addTee` / `removeTee` are `onlyOwner` with no delay or attestation gate (`packages/l1-contracts/src/TeeRegistry.sol`). DESIGN §Setup explicitly puts the registration logic out of scope; the POC's owner-only registry is the placeholder. Spec §0 should treat `enclave_pks_known` as adversary-resistant only by assumption on the periphery.

---

**Next step.** With §11 resolved, the easiest first formalization target is the deposit/withdraw skeleton (§5 minus migration, §6 minus the unbuilt `EnclaveSpendValid`). Transcribe `DepositDigest`, `WithdrawalInitDigest`, `WithdrawalFinalDigest`, and the `OxideBinding` log structure into Lean as the concrete witnesses §6 refers to, then attack L8 and L3 first; L1 stays blocked on the §12.2 afternoon-provenance work.
