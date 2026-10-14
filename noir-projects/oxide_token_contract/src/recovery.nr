//! Withdrawal recovery chunks reach the token in capsules, not in call arguments.
//!
//! A chunk holds the TEE's withdrawal signature, which exists only after the TEE has signed the simulated tx. An owner
//! who delegates `withdraw` signs an authwit over the call's arguments, and a wallet may have to get that signature
//! before it simulates (for example, a passkey prompt at the user's click). If the chunk were an argument, the authwit
//! would have to cover data that does not exist yet.
//!
//! So the tx sender supplies the chunks, and the owner's authwit does not cover them. This is safe because the purpose
//! of authwits is to allow contract A to call contract B on behalf of contract C it is not to sign over capsules.
//!
//! The client puts the chunks of all withdrawals in the tx at consecutive indexes, and each capsule tells if the same
//! withdrawal has a further chunk. The token reads them through one index in a `TransientValue`, which all its call
//! frames in the tx share. Nothing resets the index, so each `withdraw` continues where the previous one stopped. Each
//! chunk that the token emits must have a capsule, also in the simulation.

use aztec::{
    messages::logs::event::MAX_EVENT_SERIALIZED_LEN,
    oracle::capsules,
    protocol::{address::AztecAddress, hash::{poseidon2_hash, sha256_to_field}, traits::{Deserialize, Serialize}},
    transient::TransientValue,
};

pub global OXIDE_TOKEN_RECOVERY_CHUNK_CAPSULE_SLOT: Field = sha256_to_field("OXIDE_TOKEN::RECOVERY_CHUNK".as_bytes());

global OXIDE_TOKEN_RECOVERY_CHUNK_INDEX_TRANSIENT_SLOT: Field =
    sha256_to_field("OXIDE_TOKEN::RECOVERY_CHUNK_INDEX".as_bytes());

/// The content of one recovery chunk capsule.
#[derive(Deserialize, Eq, Serialize)]
pub struct RecoveryChunk {
    /// The fields of the `WithdrawalRecoveryChunk` event.
    pub fields: [Field; MAX_EVENT_SERIALIZED_LEN],
    /// True if the next chunk of the tx belongs to the same withdrawal.
    pub has_next: bool,
}

/// Returns the next recovery chunk of the tx. The client puts the chunks at consecutive indexes, in the order that the
/// token emits them. A missing chunk aborts.
pub unconstrained fn next_recovery_chunk(contract_address: AztecAddress) -> RecoveryChunk {
    let index = next_recovery_chunk_index();
    let position = index as u32;
    capsules::load(
        contract_address,
        recovery_chunk_capsule_slot(index),
        AztecAddress::zero(),
    )
        .expect(f"Recovery chunk {position} is missing")
}

pub fn recovery_chunk_capsule_slot(index: Field) -> Field {
    poseidon2_hash([OXIDE_TOKEN_RECOVERY_CHUNK_CAPSULE_SLOT, index])
}

unconstrained fn next_recovery_chunk_index() -> Field {
    let index = TransientValue::at(OXIDE_TOKEN_RECOVERY_CHUNK_INDEX_TRANSIENT_SLOT);
    let current = index.read().unwrap_or(0);
    index.store(current + 1);
    current
}

mod test {
    use super::{next_recovery_chunk, recovery_chunk_capsule_slot, RecoveryChunk};
    use aztec::{
        messages::logs::event::MAX_EVENT_SERIALIZED_LEN, oracle::capsules, protocol::address::AztecAddress,
        test::helpers::test_environment::TestEnvironment,
    };

    #[test]
    unconstrained fn returns_the_chunks_in_index_order() {
        let mut env = TestEnvironment::new();
        let token = env.create_light_account();
        env.utility_context_at(token, |context| {
            let address = context.this_address();
            capsules::store(
                address,
                recovery_chunk_capsule_slot(0),
                RecoveryChunk { fields: [1; MAX_EVENT_SERIALIZED_LEN], has_next: true },
                AztecAddress::zero(),
            );
            capsules::store(
                address,
                recovery_chunk_capsule_slot(1),
                RecoveryChunk { fields: [2; MAX_EVENT_SERIALIZED_LEN], has_next: false },
                AztecAddress::zero(),
            );
            assert_eq(
                next_recovery_chunk(address),
                RecoveryChunk { fields: [1; MAX_EVENT_SERIALIZED_LEN], has_next: true },
            );
            assert_eq(
                next_recovery_chunk(address),
                RecoveryChunk { fields: [2; MAX_EVENT_SERIALIZED_LEN], has_next: false },
            );
        });
    }

    #[test(should_fail_with = "Recovery chunk 0 is missing")]
    unconstrained fn rejects_a_missing_chunk() {
        let mut env = TestEnvironment::new();
        let token = env.create_light_account();
        env.utility_context_at(token, |context| { let _ = next_recovery_chunk(context.this_address()); });
    }
}
