---
"@oxide/scripts": minor
---

`deploy:bridge` now deploys both escape-door HonkVerifiers and wires them into the corresponding `TEEPortal` constructor slots: `FrozenNotesEscapeDoorVerifier` for `withdrawFrozenNotes` and the new `UnclaimedDepositEscapeDoorVerifier` for `withdrawUnclaimedDeposit`. The script prints both addresses (`FROZEN_NOTES_EXIT_VERIFIER_ADDRESS`, `UNCLAIMED_DEPOSIT_EXIT_VERIFIER_ADDRESS`) and `.env.example` declares both. The `ops:withdraw-frozen-notes` script picks up the renamed client API (`getFrozenNotesExitCandidates`, `MAX_FROZEN_NOTES_PER_EXIT`).
