// TODO(benesjan): Consider moving this into deposit_message_hashing.nr and merge oxide_token_lib and oxide_lib
use aztec::protocol::{address::AztecAddress, hash::sha256_to_field, traits::ToField};

use crate::constants::DOM_SEP__RECIPIENT_COMMITMENT;
use crate::serialization::fields_to_be_bytes;

/// The commitment hiding recipient from L1 - it's passed to Inbox.sol as secretHash arg by the OxidePortal.sol.
pub fn compute_recipient_commitment(shared_secret_salt: Field, recipient: AztecAddress) -> Field {
    sha256_to_field(fields_to_be_bytes([
        DOM_SEP__RECIPIENT_COMMITMENT,
        shared_secret_salt,
        recipient.to_field(),
    ]))
}
