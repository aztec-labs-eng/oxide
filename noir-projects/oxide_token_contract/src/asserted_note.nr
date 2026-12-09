use super::randomness::next_randomness;
use aztec::{
    context::PrivateContext,
    keys::getters::{get_nhk_app, get_public_keys, try_get_public_keys},
    macros::notes::custom_note,
    note::note_interface::NoteHash,
    protocol::{address::AztecAddress, traits::{Deserialize, Packable, Serialize}},
};
use oxide_token_lib::note::{compute_inner_note_hash, compute_inner_nullifier};

#[derive(Deserialize, Eq, Packable, Serialize)]
#[custom_note]
pub struct AssertedNote {
    pub amount: u128,
    pub randomness: Field,
}

impl NoteHash for AssertedNote {
    fn compute_note_hash(
        self,
        owner: AztecAddress,
        storage_slot: Field,
        _randomness: Field, // Aztec_nr randomness: unused
    ) -> Field {
        compute_inner_note_hash(self.amount, owner, storage_slot, self.randomness)
    }

    fn compute_nullifier(
        self,
        context: &mut PrivateContext,
        owner: AztecAddress,
        note_hash_for_nullification: Field,
    ) -> Field {
        let owner_npk_m_hash = get_public_keys(owner).npk_m_hash;
        let secret = context.request_nhk_app(owner_npk_m_hash);
        compute_inner_nullifier(note_hash_for_nullification, secret)
    }

    unconstrained fn compute_nullifier_unconstrained(
        self,
        owner: AztecAddress,
        note_hash_for_nullification: Field,
    ) -> Option<Field> {
        try_get_public_keys(owner).map(|public_keys| {
            let owner_npk_m_hash = public_keys.npk_m_hash;
            let secret = get_nhk_app(owner_npk_m_hash);
            compute_inner_nullifier(note_hash_for_nullification, secret)
        })
    }
}

impl AssertedNote {
    pub fn create(context: &mut PrivateContext, amount: u128) -> Self {
        // Safety: Randomness is really just a prover chosen value.
        let randomness = unsafe { next_randomness(context.this_address()) };

        Self { amount, randomness }
    }
}
