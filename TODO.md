# Current TEE TODO

This file is the authoritative remaining-work list for the current
TEE-over-Noir model.

Constraints:

- Noir is an untrusted base layer.
- The TEE does the real reconstruction and checking off-chain.
- `Portal.withdraw` is the only on-chain gate that verifies a TEE attestation.
- Noir does **not** verify `tee_sig` in-circuit.
- Any registered TEE may sign; it does **not** need to be the same key across
  phases.

## Main unlock: Alvaro's provenance / wellformedness path

These items are the main dependency. They unlock the strict tx checks that are
still lax in the current e2e.

- [ ] Wire `packages/tee/src/phases/afternoon.ts::runAfternoon` to provenance /
      wellformedness witnesses instead of trusting caller-supplied
      `notesToExit`, `changeNote`, and `nskM`.
- [ ] Re-read the originating tx's `OxideBinding` when spending a note and bind
      it to the prior TEE attestation.
- [ ] Replace the synthetic note + random `nskM` e2e path with real
      provenance-backed note material.
- [ ] Bind `nskM` / nullifier authority to the actual account being spent from.
- [ ] Extend the witness shape to transfer-chained notes once transfers are in
      scope.

## Lands right after provenance

- [ ] Replace the `rawNoteHash` stub in `packages/tee/src/note.ts` with the
      real note hash derivation.
- [ ] Replace the `innerNullifier` stub in `packages/tee/src/note.ts` with the
      real nullifier derivation.
- [ ] Turn on `strictness.txNullifiersPresent` once `afternoon` is driven by
      real provenance-backed inputs.
      This is the off-chain enforcement that the withdrawal tx effect
      actually contains the full `requiredNullifiers` set the TEE approved.
- [ ] Turn on `strictness.txNotesPresent` once the flow carries real
      `validNotes`.
      This is the off-chain enforcement that the same tx effect also carries
      the approved note outputs / change outputs the TEE committed to.

## Independent TEE / client hardening

- [x] Pin `breakfast`'s inbox witness reconstruction to the same frozen L1
      block that `breakfast` verifies against.
- [x] Replace `AztecNodeL2Client.isAncestor` with a real canonical-chain
      ancestry check.
- [ ] If we keep `breakfast`'s nullifier preflight, make
      `AztecNodeL2Client.hasNullifier` read against a proven block rather than
      `"latest"`.
      Under the current model this is best-effort replay hygiene, not the main
      safety boundary; canonical nullifier uniqueness over time is assumed to
      come from the network.
- [x] Add an off-chain latest-state `Portal.$isWithdrawalSpent` preflight before
      signing.

## Operational cleanup

- [ ] Seed `TeeRegistry` in real deploy flows, not just tests.
- [ ] Decide the key-rotation / historical-membership story for
      `TeeRegistry`.
- [ ] Move `TEE.withRandomSigner` to test-only helpers.
