---
"@oxide/scripts": minor
---

`deploy:bridge` now deploys both escape-door HonkVerifiers and wires them into the corresponding `TEEPortal` constructor slots: `FrozenNotesEscapeDoorVerifier` for `withdrawFrozenNotes` and the new `FrozenMessageEscapeDoorVerifier` for `withdrawFrozenMessage`. The script prints both addresses (`FROZEN_NOTES_ESCAPE_DOOR_VERIFIER_ADDRESS`, `FROZEN_MESSAGE_ESCAPE_DOOR_VERIFIER_ADDRESS`) and `.env.example` declares both. The `ops:withdraw-frozen-notes` script picks up the renamed client API (`getFrozenNotesEscapeDoorCandidates`, `MAX_FROZEN_NOTES_PER_ESCAPE_DOOR`).
