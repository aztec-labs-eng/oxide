// Shared helpers used by both `asserted_token_contract` (the L2 token) and the escape-door circuits
// (`asserted_token_escape_door`, `unclaimed_deposit_escape_door`). Hoisted into a single crate so the
// contract's note-hash / content-hash formulas and the circuits' recomputations can't drift - drift
// would silently invalidate every outstanding escape-door proof.
pub mod content_hash;
pub mod note;
