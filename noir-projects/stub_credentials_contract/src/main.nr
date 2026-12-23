use aztec::macros::aztec;

mod credential_note;
mod test;

/// A credentials contract for tests. `issue` stores a credential for the caller and checks no proof.
///
/// `assert_held_until` and `held_until` have the same interface as the read of a real credentials contract, so a
/// test can give this contract to `DepositAuth` as a tier's credentials contract.
#[aztec]
pub contract StubCredentials {
    use crate::credential_note::CredentialNote;
    use aztec::{
        macros::{functions::{external, view}, storage::storage},
        messages::delivery::MessageDelivery,
        note::{
            note_getter_options::{NoteGetterOptions, SortOrder},
            note_interface::NoteProperties,
            note_viewer_options::NoteViewerOptions,
        },
        protocol::address::AztecAddress,
        state_vars::{Owned, PrivateSet},
        utils::comparison::Comparator,
    };

    #[storage]
    struct Storage<Context> {
        credentials: Owned<PrivateSet<CredentialNote, Context>, Context>,
    }

    /// Stores a credential for the caller, for `policy_id`, valid until `held_until`.
    #[external("private")]
    fn issue(policy_id: u128, held_until: u64) {
        self.storage.credentials.at(self.msg_sender()).insert(CredentialNote { policy_id, held_until }).deliver(
            MessageDelivery::onchain_unconstrained(),
        );
    }

    /// Fails unless `account` holds a credential for `policy_id` that is valid through `deadline`.
    ///
    /// The note is read, not nullified.
    #[external("private")]
    #[view]
    fn assert_held_until(account: AztecAddress, policy_id: u128, deadline: u64) {
        let options = NoteGetterOptions::new()
            .select(CredentialNote::properties().policy_id, Comparator.EQ, policy_id)
            .select(CredentialNote::properties().held_until, Comparator.GTE, deadline)
            .set_limit(1);
        assert(
            self.storage.credentials.at(account).get_notes(options).len() == 1,
            "no credential through the deadline",
        );
    }

    /// Returns the latest expiry of the credentials that `account` holds for `policy_id`, or 0 when it holds none.
    #[external("utility")]
    unconstrained fn held_until(account: AztecAddress, policy_id: u128) -> u64 {
        let options = NoteViewerOptions::new()
            .select(CredentialNote::properties().policy_id, Comparator.EQ, policy_id)
            .sort(CredentialNote::properties().held_until, SortOrder.DESC)
            .set_limit(1);
        let notes = self.storage.credentials.at(account).view_notes(options);
        if notes.len() == 0 {
            0
        } else {
            notes.get(0).held_until
        }
    }
}
