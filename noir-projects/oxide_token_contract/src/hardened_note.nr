use super::k1_verify::Signature;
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
pub struct HardenedNote {
    pub amount: u128,
    pub randomness: Field,
    pub signature: Signature,
    pub manifest_digest: Field,
    pub output_index: u32,
}

impl NoteHash for HardenedNote {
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

pub fn preprocess_notes_min_sum(
    notes: [Option<aztec::note::HintedNote<HardenedNote>>; aztec::protocol::constants::MAX_NOTE_HASH_READ_REQUESTS_PER_CALL],
    min_sum: u128,
) -> [Option<aztec::note::HintedNote<HardenedNote>>; aztec::protocol::constants::MAX_NOTE_HASH_READ_REQUESTS_PER_CALL] {
    let mut selected = [Option::none(); aztec::protocol::constants::MAX_NOTE_HASH_READ_REQUESTS_PER_CALL];
    let mut sum: u128 = 0;
    for i in 0..notes.len() {
        if notes[i].is_some() & (sum < min_sum) {
            let hinted_note = notes[i].unwrap_unchecked();
            selected[i] = Option::some(hinted_note);
            sum += hinted_note.note.amount;
        }
    }
    selected
}

#[derive(Serialize)]
struct HardenedNullificationEffect {
    identifier: Field,
    typ: u8,
    amount: u128,
    owner: AztecAddress,
    randomness: Field,
    storage_slot: Field,
    proven_note_hash: Field,
    metadata: aztec::note::note_metadata::NoteMetadata,
    signature: Signature,
    creation_tx_hash: Field,
    manifest_digest: Field,
    output_index: u32,
}

pub unconstrained fn emit_nullification_effect(token: AztecAddress, note: aztec::note::ConfirmedNote<HardenedNote>) {
    let origin = aztec::oracle::notes::get_settled_note_origin(
        note.note.compute_note_hash(note.owner, note.storage_slot, note.randomness),
        token,
        note.metadata.to_settled().note_nonce(),
    )
        .expect(f"hardened input has no settled origin");
    aztec::oracle::offchain_effect::emit_offchain_effect(
        HardenedNullificationEffect {
            identifier: oxide_lib::constants::ACCOUNTING_EFFECT_IDENTIFIER,
            typ: oxide_lib::constants::HARDENED_NULLIFICATION_EFFECT_TYPE,
            amount: note.note.amount,
            owner: note.owner,
            randomness: note.note.randomness,
            storage_slot: note.storage_slot,
            proven_note_hash: note.proven_note_hash,
            metadata: note.metadata,
            signature: note.note.signature,
            creation_tx_hash: origin.tx_hash,
            manifest_digest: note.note.manifest_digest,
            output_index: note.note.output_index,
        },
    );
}

pub unconstrained fn balance_of_with_offset(
    notes_set: aztec::state_vars::PrivateSet<HardenedNote, aztec::context::UtilityContext>,
    offset: u32,
) -> u128 {
    let options = aztec::note::note_viewer_options::NoteViewerOptions::<HardenedNote, <HardenedNote as Packable>::N>::new()
        .set_offset(offset);
    let notes = notes_set.view_notes(options);
    let mut balance: u128 = 0;
    for i in 0..options.limit {
        if i < notes.len() {
            balance += notes.get_unchecked(i).amount;
        }
    }
    if notes.len() == options.limit {
        balance += balance_of_with_offset(notes_set, offset + options.limit);
    }
    balance
}
