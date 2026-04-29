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
PortalState
  locked              : Nat
  consumed            : Set (TxHash × MsgHash)
  enclave_pks_known   : Set PubKey                  -- L1-side mirror
  rollup_version      : Nat
  freeze              : Option FrozenSnapshot
  frozen_nullifiers   : Set Nullifier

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
T_deposit         PortalState × Amount × RecipientHash × KycToken              → PortalState
T_l1withdraw      PortalState × ExitMsg × L1Cosig × OutboxProof × ProvenProof  → PortalState
T_freeze          PortalState × FrozenSnapshot                                 → PortalState
T_recover_msg     PortalState × ExitMsg × OutboxProof × FrozenProof            → PortalState
T_recover_notes   PortalState × NoirProof × Set Nullifier × Recipient × Amount → PortalState
T_register_pk     PortalState × PubKey × ProofOfL2Registration                 → PortalState
```

L2-side, opaque to L1 except via `archive` / `public_data` reads:

```text
T_block_step      L2Trusted × kpi   → L2Trusted     -- adversarial per §2
T_l1_to_l2        L2Trusted × L1L2Msg → L2Trusted   -- triggered by T_deposit
```

Enclave functions (pure, stateless):

```text
e_sign_claim   ClaimInputs            → Option NoteSig
e_sign_note    SpendInputs × OutNote  → Option NoteSig
e_sign_exit    SpendInputs × ExitMsg  → Option (Option NoteSig × ExitSig)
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

## §11 Holes to fill before Lean

- exact formula for `silo(·)` and `digest(·)` (does the note hash include the enclave sig?);
- whether `e_sign_exit`'s change note shares a single `tee_notes` set with the exit, or has its own;
- log-selector encoding for `requiredNullifiers`, `teeNotes`, `teeExits`, `teeMetadata`;
- definition of `nullifier_for_l1_msg`;
- stealth-address recipient-identity equivalence for L7 (per-user containment may be quotiented by stealth-address derivation);
- the exact `archive_proven` predicate — epoch-proven vs checkpoint-proven, and how `freeze` interacts;
- `EnclaveClaimValid` deposit-time checks beyond the membership proof (e.g. token / recipient binding).

---

**Next step.** Expand the `*_ok` atoms in §6 by walking `DESIGN.md` §Transfer / §Withdrawal end-to-end, then transcribe §1–§7 into Lean (`structure`, `inductive`, `def`) before attempting any proof body. L8 and L3 are the easiest first proof targets; L1 is the keystone.
