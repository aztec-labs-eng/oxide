//! Shared logic of the Oxide refund circuits.

mod frozen_tip;
mod refund_destination_signature;
pub mod test_fixtures;

pub use frozen_tip::assert_is_frozen_tip;
pub use refund_destination_signature::{assert_valid_refund_destination_signature, RefundDestinationSignature};
