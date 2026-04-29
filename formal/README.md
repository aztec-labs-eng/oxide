# Oxide Bridge — Lean Soundness Proof (v0)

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

## What is proved

| Lemma | Status | Notes |
|-------|--------|-------|
| **L8a** `L8_records_digest` | ✅ proved | `Portal.withdraw` records the digest as spent on success. |
| **L8b** `L8_replay_rejected` | ✅ proved | An already-spent digest is rejected. |
| **L8** `L8_no_double_spend` | ✅ proved | No two successful withdrawals share a digest. |
| **L3** `L3_req_nulls_unique_tx` | ✅ proved | Discharged via the committee-uniqueness axiom. |
| **L1** `L1_spec_afternoon_sound` | ⚠️ `sorry` | Structural induction over the attestation chain; obligation stated, body deferred to §11 atom expansion. |
| **§8** `bridge_solvency` | ⚠️ `sorry` | Reduces to L1 + L3 + L5 + L7 + L8 once L1 is done. |
| **§12** `impl_does_not_satisfy_contract` | ✅ **proved** | The counterexample showing the *current implementation* fails the spec contract. |

## The stop point

The proof attempt halts at `L1_spec_afternoon_sound`. There are two reasons,
distinct in nature:

1. **Spec-side completeness.** The spec proof of L1 needs the bodies of the
   `*_ok` atoms in §6 (`AddrPreimageOk`, `AncestorProofOk`, etc.). Those are
   left opaque in v0 deliberately (per FORMAL_SPEC.md §11). Filling them in
   is mechanical — DESIGN.md §Transfer dictates each — but is several hours
   of careful Lean work. It is **provable in principle**; we have not
   discharged it yet.

2. **Implementation-side soundness.** The current `runAfternoon`
   (`packages/tee/src/phases/afternoon.ts`) does not implement
   `EnclaveSpendValid`: per the TODO at line 49–61, `notesToExit`,
   `changeNote`, and `nskM` are trusted blindly. We **prove** that this
   weaker function falsifies `EnclaveContract` (`impl_does_not_satisfy_contract`
   in `Oxide.lean`). This means the bridge-solvency theorem is **not true
   of the current code** — even though it would be true of the spec.

(2) is the load-bearing finding. (1) is just paperwork.

## The counterexample, in plain language

The adversary fabricates a note `fakeNote` (any owner / amount / randomness)
and packages it into a `SpendInputs` whose value-conservation check
trivially passes (input amount = exit amount). The implementation's
`runAfternoon`:

```ts
// packages/tee/src/phases/afternoon.ts
for (const note of input.notesToExit) {
  requiredNullifiers.push(
    await computeSiloedNullifier(config.l2Bridge, note, input.nskM),
  );
  inAmount += note.amount;
}
// ... no validation of where `note` came from ...
const teeSig = signer.sign(withdrawalDigest);
return { ..., teeSig };
```

returns a TEE-signed withdrawal-init digest. The adversary's compromised
private kernel then:

* emits the fabricated nullifier in `tx_effects.nullifiers`;
* emits the L2→L1 exit message;
* emits a forged `OxideBinding(notes_hash, exits_hash)` matching the digest
  the TEE signed (`only_self` on `_yeet` is bypassable because the kernel
  can forge `msg_sender` on public calls — see `attacker-capabilities.md`).

`runEvening` then:

* finds the matching nullifier in `tx_effects` (✅ adversary emitted it);
* finds the binding (✅ adversary forged it);
* recovers the initiation TEE signer and confirms it is in `TeeRegistry` (✅);
* signs the final L1 cosig.

`Portal.withdraw` accepts the cosig and the outbox membership proof (the
exit message really is in the outbox, because the rollup outbox doesn't
care about provenance) and releases funds.

**The bridge is drained.** No deposit ever occurred.

## What does *not* fix this

* **Strictness flags on.** `txNullifiersPresent` and `txNotesPresent` only
  check that the nullifiers / notes the *afternoon TEE was told about* are
  present in `tx_effects`. The adversary tells the afternoon TEE about
  `fakeNote`, then has the kernel emit `nullifier(fakeNote)` — both
  consistent, both meaningless.
* **`OxideBinding` `only_self` guard.** The AVM enforces `msg_sender == self`
  inside `_yeet`, but the private kernel chooses `msg_sender` of public
  calls (DESIGN.md §"big caveat", `attacker-capabilities.md` ⊳
  `PublicCallRequest.msg_sender`). A compromised kernel can call `_yeet`
  with arbitrary arguments while presenting `msg_sender = bridge`.
* **`$isWithdrawalSpent` on Portal.** Only prevents *replay* of the same
  digest. A fresh fabricated withdrawal has a fresh digest.
* **`computeL1ToL2MessageNullifier` uniqueness.** This protects against
  re-claiming the *same* deposit twice. It does not protect against
  withdrawing without any deposit.

## What does fix it

The DESIGN's chain-of-attestations check, applied per input note in
`runAfternoon`. Concretely:

1. Caller passes, per `notesToExit[i]`:
   - the creation-tx hash that produced this note;
   - an ancestor proof of those tx-effects under the current anchor;
   - the prior TEE attestation (`NoteSig`) over the prior digest;
   - the prior signer's pubkey.
2. `runAfternoon` fetches `tx_effects` for the creation tx, reconstructs
   the `OxideBinding`, verifies the prior TEE signature over the prior
   digest, and asserts the prior signer is `isRegisteredTee` at the prior
   anchor (looked up via `L1Snapshot.isRegisteredTee`).
3. If any check fails, refuse to sign.

This grounds out at deposits via `e_sign_claim` (already implemented in
`runBreakfast`). With this in place, `L1_spec_afternoon_sound` becomes a
straight inductive proof, and `bridge_solvency` follows.

The structure is identical to what DESIGN.md §Transfer describes — the
implementation is just behind the design here.

## Trust footprint

The proof relies on:

* **Cryptographic axioms** (A1–A4 in `Oxide.lean`): signature unforgeability,
  hash collision-resistance, Merkle proof soundness + monotonicity. These
  are intentionally not proved; standard assumption.
* **Committee uniqueness axiom** (`committee_nullifier_uniqueness`): the
  Aztec rollup contract enforces that the same nullifier cannot appear in
  two distinct tx effects. This is the (C1) constraint in §2 of FORMAL_SPEC.md
  and is enforced by the rollup state-transition function.
* **Witness axioms** (`fakeSpend_inputs_axiom`, `badState_no_l1msgs_axiom`,
  `fakeNote_no_transfer_chain_axiom`, `fakeSpend_balanced_axiom`): these
  just exhibit the counterexample. They say "an empty deposit set exists"
  and "a fabricated note exists" — they are not soundness assumptions.

`#print axioms impl_does_not_satisfy_contract` lists exactly these as the
trust footprint of the unsoundness theorem; everything else is core Lean.

## Next steps

1. Close §12.2 in the implementation (note-provenance check in
   `runAfternoon`). Until this lands, no further proof work is meaningful.
2. After that, expand the `*_ok` atoms in §6 of FORMAL_SPEC.md and discharge
   `L1_spec_afternoon_sound`.
3. Prove L5 (cosig ⇒ `LegitExit`), L7 (per-user containment), then
   `bridge_solvency` reduces to bookkeeping.
