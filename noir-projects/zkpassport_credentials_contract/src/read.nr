use crate::credential_note::CredentialNote;
use aztec::{
    context::PrivateContext,
    history::note::assert_local_note_was_not_nullified_by,
    note::{note_getter_options::{NoteGetterOptions, SortOrder}, note_interface::NoteProperties},
    protocol::traits::Packable,
    state_vars::PrivateSet,
    utils::comparison::Comparator,
};

/// Selects the credential for `policy_id` that ends last, if it is held through `deadline` and no ban ended it. The
/// order is a hint of the
/// PXE, not a guarantee.
pub(crate) fn credential_options(
    policy_id: u128,
    ban_count: u32,
    deadline: u64,
) -> NoteGetterOptions<CredentialNote, <CredentialNote as Packable>::N, Field, Field> {
    NoteGetterOptions::new()
        .select(CredentialNote::properties().policy_id, Comparator.EQ, policy_id)
        .select(CredentialNote::properties().ban_count, Comparator.EQ, ban_count)
        .select(CredentialNote::properties().held_until, Comparator.GTE, deadline)
        .sort(CredentialNote::properties().held_until, SortOrder.DESC)
        .set_limit(1)
}

/// Returns the credential that `options` selects. Fails when there is none, and when the credential was renounced at the
/// anchor block. `get_notes` constrains the selects, but not that a note is not nullified, and a read leaves no
/// nullifier for the kernel to check.
pub(crate) fn read_credential(
    context: &mut PrivateContext,
    credentials: PrivateSet<CredentialNote, &mut PrivateContext>,
    options: NoteGetterOptions<CredentialNote, <CredentialNote as Packable>::N, Field, Field>,
) -> CredentialNote {
    let notes = credentials.get_notes(options);
    assert(notes.len() == 1, "no credential through the deadline");
    let credential = notes.get(0);
    assert_local_note_was_not_nullified_by(context.get_anchor_block_header(), credential, context);
    credential.note
}

/// Fails unless a credential for `policy_id` is held when the transaction is included in a block.
pub(crate) fn read_held_at_inclusion(
    context: &mut PrivateContext,
    credentials: PrivateSet<CredentialNote, &mut PrivateContext>,
    policy_id: u128,
    ban_count: u32,
) {
    let options = credential_options(
        policy_id,
        ban_count,
        context.get_anchor_block_header().timestamp(),
    );
    let credential = read_credential(context, credentials, options);
    context.set_expiration_timestamp(credential.held_until);
}
