# Oxide Bridge — Lean Soundness Proof (v0.1)

This is a Lean 4 formalization targeting the bridge-solvency theorem in
`../FORMAL_SPEC.md` §8: the L1 portal cannot be drained beyond what was
honestly deposited, even when the adversary controls the private kernel.

## Layout

```
formal/
├── lakefile.lean      -- Lake build config (no mathlib dependency)
├── lean-toolchain     -- pinned to leanprover/lean4:v4.12.0
├── Oxide/
│   └── Oxide.lean     -- the entire proof, organized by FORMAL_SPEC.md section
└── README.md          -- this file
```

Build with:

```sh
cd formal/
lake build
```

(Requires `elan`; see <https://leanprover-community.github.io/get_started.html>.)

## What is proved (v0.1)

| Lemma | Status | Notes |
|-------|--------|-------|
| **L8a** `L8a_records_withdrawal` / `L8a_replay_rejected` / `L8a_no_double_withdraw` | ✅ proved | `withdrawals_spent` is monotone; replays of an already-spent `ExitFinalDigest` are rejected. |
| **L8b** `L8b_records_forced_exit` / `L8b_replay_rejected` / `L8b_no_double_forced_exit` | ✅ proved | `forced_exit_nullifiers_spent` is monotone; a nullifier consumed once cannot be consumed again. |
| **L6a** `L6a_records_outbox` / `L6a_replay_rejected` / `L6a_no_double_consume` | ✅ proved | `consumed_outbox` is monotone for `T_recover_msg`. |
| **L6** `L6_cross_path_disjoint` | ✅ proved | Boolean exclusivity of "frozen-archive includes ν" vs. "frozen-archive excludes ν". The full cross-path partition (`L6_partition`) requires modelling the Noir verifier's non-inclusion contract — left as `True` placeholder. |
| **L3** `L3_req_nulls_unique_tx` | ✅ proved | Discharged via the `committee_nullifier_uniqueness` axiom (C1 of §2). |
| **L1** `L1_spec_e_sign_note_sound` | ⚠️ `sorry` | Structural induction over the attestation chain. Blocked on FORMAL_SPEC §12.1: TEE signer registry not yet checked at `metadata.anchor_block_hash`. |
| **§8** `bridge_solvency` | ⚠️ `sorry` | Reduces to L1 + L5 + L6 + L7 + L8 once L1 is done. |

`#print axioms` confirms the trust footprint. The discharged
double-spend lemmas depend only on Lean core (`propext`, `Quot.sound`).
`L3` adds `committee_nullifier_uniqueness`. `L6_cross_path_disjoint`
depends on **no** axioms.

## The stop point

The proof attempt halts at `L1_spec_e_sign_note_sound`. Two reasons,
distinct in nature:

1. **Implementation-side completeness — FORMAL_SPEC §12 S-1.** Per
   DESIGN.md:158 the signer-registry check should be a Merkle proof of
   `approved_signers[poseidon2_hash([pkX, pkY])] = true` against the
   public-data root of the **operation's anchor block** (not the prior
   `metadata.anchor_block_hash`, and not the PXE head).
   `TeeSigner.validateSpends` (`signer.ts:508`) and `signExitFinalization`
   (`signer.ts:732`) skip the check entirely (TODO in source). Sync-side
   (`validation.nr::validate_signer_registration`) reads at the PXE head
   via `UtilityContext::new()`, which is forward of the operation
   anchor and therefore accepts late-registered signatures the
   spec-correct check would reject. Until this lands,
   `enclave_pk_registered_at` is an assumption rather than something
   the implementation enforces.

2. **Spec-side atom expansion.** The bodies of `addr_preimage_ok`,
   `nsk_ok`, `ancestor_effects_proof_ok`, `siloed_unique_match`, etc.
   are left opaque per FORMAL_SPEC §6. Filling them in is mechanical
   (DESIGN.md §Transfer dictates each) but hours of careful Lean work.

(1) is the load-bearing finding. (2) is paperwork.

A second implementation gap, **FORMAL_SPEC §12 S-2**, is encoded by
`EnclaveForcedExitValid` (binding `operation.anchor`'s archive root to
`freeze.archive_root`). The L1 contract's Noir verifier catches the
worst case in production, but the spec / proof requires the binding
explicit so L6's cross-path disjointness goes through against this
code path. One-line fix in `signForcedExitFinalization`.

## What changed since v0

The v0 README's headline finding was `impl_does_not_satisfy_contract` —
a counterexample showing the then-current `runAfternoon`
(`packages/tee/src/phases/afternoon.ts`) accepted any fabricated note
because it skipped note-provenance validation. **That counterexample
has been retired.** `runAfternoon` no longer exists; its successor
`TeeSigner.validateSpends` performs the chain-of-attestations check
that DESIGN §Transfer specifies (creation-tx hash + ancestor proof +
prior TEE signature reconstruction). The v0 §12.2 gap is closed.

The new v0.1 stop-point is narrower: the signer-registry-at-anchor
gap (S-1) described above. It is also a much smaller code change —
adding the operation-anchor Merkle lookup to `validateSpends` — and
corresponds to a single conjunct (`enclave_pk_registered_at`) in the
spec.

The other significant additions in v0.1:

- **Freeze + forced-exit are now real transitions.** `T_freeze`,
  `T_recover_msg`, and `T_recover_notes` are encoded in
  `Oxide.Oxide` and the L6 / L8 monotonicity arguments are discharged
  for the new replay sets (`forced_exit_nullifiers_spent`, redundantly
  `consumed_outbox`).
- **Crypto split.** Grumpkin-Schnorr-Poseidon2 (L2 side) and
  Secp256k1 ECDSA (L1 side) are distinct oracles, and signature types
  (`GrumpkinSig`, `EcdsaSig`) are explicitly distinguished.
- **`TeeSignedData` parametric preimage.** The implementation collapses
  DESIGN's per-flavour digests into one Grumpkin preimage with a
  `domain ∈ {NOTE, EXIT}` tag; that's reflected directly in §4.
- **Stealth recipient hash.** `EnclaveClaimValid` now references
  `stealth_recipient_hash(secret, recipient, portal, chainId)` per
  FORMAL_SPEC §11.

## Trust footprint

The proof relies on:

- **Cryptographic axioms** (A1g/A1e/A2/A3/A4 in `Oxide.lean`):
  Grumpkin-Schnorr-Poseidon2 unforgeability, Secp256k1 ECDSA
  unforgeability, sha256 + poseidon2 collision-resistance, Merkle
  proof soundness + monotonicity. Standard cryptographic assumptions.
- **Committee uniqueness axiom** (`committee_nullifier_uniqueness`):
  the rollup state-transition function rejects duplicate nullifiers
  in tx effects (FORMAL_SPEC §2 (C1)).
- **§12.1 assumption.** `enclave_pk_registered_at` is currently an
  opaque predicate — the implementation does not enforce it at the
  past anchor. Closing this is out-of-scope for the proof and
  in-scope for the TEE refactor.

## Next steps (in spec-recommended order)

1. **Land §12 S-1.** Add an operation-anchor Merkle lookup of
   `approved_signers[poseidon2_hash([pkX, pkY])]` to
   `TeeSigner.validateSpends` and `signExitFinalization`, against
   `operation.anchorBlockHeader.state.partial.publicDataTree.root`.
   Sync-side (`validation.nr`) is a recipient sanity check; reading
   at PXE head there is acceptable.
2. **Land §12 S-2.** In `signForcedExitFinalization`, assert
   `operation.anchorBlockHeader.hash() == archiveRoot` (or its
   block-hash equivalent). One line; closes the L6 cross-path
   binding obligation.
3. **Expand the §6 atoms.** Fill in `*_ok` predicate bodies. With
   S-1 closed, `L1_spec_e_sign_note_sound` discharges by structural
   induction on the chain of attestations.
4. **Prove L5, L7.** L5 (cosig ⇒ `LegitExit`) and L7 (per-user
   exit-chain containment) are bookkeeping over the inductive `Legit`
   / `LegitExit` structure once L1 is done.
5. **Discharge L6 cross-path partition.** Model the
   `withdrawFrozenNotes` Noir-proof contract (frozen-archive
   non-inclusion) and replace `L6_partition`'s `True` placeholder.
6. **`bridge_solvency` falls out.** L1 + L5 + L6 + L7 + L8 compose by
   induction on trace length.
