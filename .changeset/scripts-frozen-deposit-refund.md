---
"@oxide/scripts": minor
---

`deploy:portal` now deploys both refund HonkVerifiers and wires them into the corresponding `OxidePortal` constructor slots: `FrozenNotesRefundVerifier` for `refundFrozenNotes` and the new `FrozenDepositRefundVerifier` for `refundFrozenDeposit`. The script prints both addresses (`FROZEN_NOTES_REFUND_VERIFIER_ADDRESS`, `FROZEN_DEPOSIT_REFUND_VERIFIER_ADDRESS`) and `.env.example` declares both. The `ops:withdraw-frozen-notes` script picks up the renamed client API (`getFrozenNotesRefundCandidates`, `MAX_FROZEN_NOTES_PER_REFUND`).
