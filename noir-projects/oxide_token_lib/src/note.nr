// Note-hash and nullifier formulas shared by the L2 contract and the refund circuits. Both sides must agree or the
// circuits' note-membership / nullifier-non-inclusion checks fail.

use aztec::protocol::{
    address::AztecAddress,
    constants::{DOM_SEP__NOTE_HASH, DOM_SEP__NOTE_NULLIFIER},
    hash::poseidon2_hash_with_separator,
    traits::ToField,
};

/// Inner note hash. The protocol siloes and uniquifies it before it lands in the note-hash tree.
pub fn compute_inner_note_hash(
    amount: u128,
    owner: AztecAddress,
    storage_slot: Field,
    randomness: Field,
) -> Field {
    poseidon2_hash_with_separator(
        [amount as Field, owner.to_field(), storage_slot, randomness],
        DOM_SEP__NOTE_HASH,
    )
}

/// Inner nullifier over the unique note hash and the owner's app-siloed nullifier key. The protocol siloes it under
/// the contract address before it lands in the nullifier tree.
pub fn compute_inner_nullifier(note_hash_for_nullification: Field, secret: Field) -> Field {
    poseidon2_hash_with_separator(
        [note_hash_for_nullification, secret],
        DOM_SEP__NOTE_NULLIFIER,
    )
}
