// Shared helpers used by both `asserted_token_contract` (the L2 token) and the refund circuits
// (`frozen_notes_refund`, `frozen_deposit_refund`). Hoisted into a single crate so the
// contract's note-hash / content-hash formulas and the circuits' recomputations can't drift - drift
// would silently invalidate every outstanding refund proof.
pub mod content_hash;
pub mod note;
