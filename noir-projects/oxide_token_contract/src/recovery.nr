//! Withdrawal recovery chunks reach the token in capsules, not in call arguments.
//!
//! A chunk holds the TEE's withdrawal signature, which exists only after the TEE has signed the simulated tx. An owner
//! who delegates `withdraw` signs an authwit over the call's arguments, and a wallet may have to get that signature
//! before it simulates (for example, a passkey prompt at the user's click). If the chunk were an argument, the authwit
//! would have to cover data that does not exist yet.
//!
//! So the tx sender supplies the chunks, and the owner's authwit does not cover them. Recovery assumes that the sender
//! cooperates. An authwit over the chunks would not remove this assumption: the sender supplies the randomness seed of
//! the withdrawal message, so the owner depends on the sender for the recovery data in any case.
//!
//! The client puts the chunks of the k-th withdrawal of the tx in a `CapsuleArray` at `recovery_chunks_capsule_slot(k)`.
//! The token counts its withdrawals in a `TransientValue`, which all its call frames in the tx share. Each chunk that
//! the token emits must have a capsule, also in the simulation.

use aztec::{
    capsules::CapsuleArray,
    messages::logs::event::MAX_EVENT_SERIALIZED_LEN,
    protocol::{address::AztecAddress, constants::MAX_L2_TO_L1_MSGS_PER_CALL, hash::{poseidon2_hash, sha256_to_field}},
    transient::TransientValue,
};

pub global OXIDE_TOKEN_RECOVERY_CHUNKS_CAPSULE_SLOT: Field = sha256_to_field("OXIDE_TOKEN::RECOVERY_CHUNKS".as_bytes());

global OXIDE_TOKEN_WITHDRAWAL_INDEX_TRANSIENT_SLOT: Field = sha256_to_field("OXIDE_TOKEN::WITHDRAWAL_INDEX".as_bytes());

/// The number of withdrawals that one `withdraw_batch` can make.
pub global MAX_BATCH_WITHDRAWALS: u32 = MAX_L2_TO_L1_MSGS_PER_CALL;

/// The number of recovery chunks that one call of a batch emits. A chunk costs its call one private log and one
/// nullifier. The first call of a batch also spends notes and delivers the change note, so 16 chunks do not fit in it.
pub global BATCH_RECOVERY_CHUNKS_PER_CALL: u32 = 8;

/// Returns the slot of the recovery chunks capsule array of the next withdrawal of the tx.
pub unconstrained fn next_recovery_chunks_slot() -> Field {
    let withdrawal_index = TransientValue::at(OXIDE_TOKEN_WITHDRAWAL_INDEX_TRANSIENT_SLOT);
    let current = withdrawal_index.read().unwrap_or(0);
    withdrawal_index.store(current + 1);
    recovery_chunks_capsule_slot(current)
}

/// Returns chunk at `index` of the recovery chunks capsule array at `chunks_slot`.
pub unconstrained fn get_recovery_chunk(
    contract_address: AztecAddress,
    chunks_slot: Field,
    index: u32,
) -> [Field; MAX_EVENT_SERIALIZED_LEN] {
    let chunks = CapsuleArray::at(contract_address, chunks_slot, AztecAddress::zero());
    assert(index < chunks.len(), f"Recovery chunk {index} is missing");
    chunks.get(index)
}

/// Returns the number of recovery chunks of capsule array at `chunks_slot`.
pub unconstrained fn get_recovery_chunk_count(contract_address: AztecAddress, chunks_slot: Field) -> u32 {
    CapsuleArray::<[Field; MAX_EVENT_SERIALIZED_LEN]>::at(contract_address, chunks_slot, AztecAddress::zero()).len()
}

/// Joins the capsule arrays at `chunks_slots` in order, and returns the page of chunks that starts at chunk
/// `first_chunk`. Also returns whether more chunks follow the page.
pub unconstrained fn get_recovery_chunk_page(
    contract_address: AztecAddress,
    chunks_slots: BoundedVec<Field, MAX_BATCH_WITHDRAWALS>,
    first_chunk: u32,
) -> (BoundedVec<[Field; MAX_EVENT_SERIALIZED_LEN], BATCH_RECOVERY_CHUNKS_PER_CALL>, bool) {
    let mut page = BoundedVec::new();
    // The position of the current array's first chunk in the joined arrays.
    let mut array_start = 0;
    for i in 0..chunks_slots.len() {
        let chunks_slot = chunks_slots.get(i);
        let chunk_count = get_recovery_chunk_count(contract_address, chunks_slot);
        assert(chunk_count > 0, f"Recovery chunks of withdrawal {i} are missing");
        for index in 0..chunk_count {
            if (array_start + index >= first_chunk) & (page.len() < page.max_len()) {
                page.push(get_recovery_chunk(contract_address, chunks_slot, index));
            }
        }
        array_start += chunk_count;
    }
    (page, first_chunk + page.len() < array_start)
}

pub fn recovery_chunks_capsule_slot(withdrawal_index: Field) -> Field {
    poseidon2_hash([OXIDE_TOKEN_RECOVERY_CHUNKS_CAPSULE_SLOT, withdrawal_index])
}

mod test {
    use super::{
        BATCH_RECOVERY_CHUNKS_PER_CALL, get_recovery_chunk, get_recovery_chunk_count, get_recovery_chunk_page,
        next_recovery_chunks_slot, recovery_chunks_capsule_slot,
    };
    use aztec::{
        capsules::CapsuleArray, messages::logs::event::MAX_EVENT_SERIALIZED_LEN, protocol::address::AztecAddress,
        test::helpers::test_environment::TestEnvironment,
    };

    #[test]
    unconstrained fn reads_the_chunks_of_each_withdrawal_from_its_own_array() {
        let mut env = TestEnvironment::new();
        let token = env.create_light_account();
        env.utility_context_at(token, |context| {
            let address = context.this_address();
            let first = CapsuleArray::at(
                address,
                recovery_chunks_capsule_slot(0),
                AztecAddress::zero(),
            );
            first.push([1; MAX_EVENT_SERIALIZED_LEN]);
            first.push([2; MAX_EVENT_SERIALIZED_LEN]);
            let second = CapsuleArray::at(
                address,
                recovery_chunks_capsule_slot(1),
                AztecAddress::zero(),
            );
            second.push([3; MAX_EVENT_SERIALIZED_LEN]);

            let first_slot = next_recovery_chunks_slot();
            assert_eq(get_recovery_chunk(address, first_slot, 0), [1; MAX_EVENT_SERIALIZED_LEN]);
            assert_eq(get_recovery_chunk(address, first_slot, 1), [2; MAX_EVENT_SERIALIZED_LEN]);
            assert_eq(get_recovery_chunk_count(address, first_slot), 2);
            let second_slot = next_recovery_chunks_slot();
            assert_eq(get_recovery_chunk(address, second_slot, 0), [3; MAX_EVENT_SERIALIZED_LEN]);
            assert_eq(get_recovery_chunk_count(address, second_slot), 1);
        });
    }

    #[test(should_fail_with = "Recovery chunk 0 is missing")]
    unconstrained fn rejects_a_missing_chunk() {
        let mut env = TestEnvironment::new();
        let token = env.create_light_account();
        env.utility_context_at(token, |context| {
            let _ = get_recovery_chunk(context.this_address(), next_recovery_chunks_slot(), 0);
        });
    }

    #[test]
    unconstrained fn pages_through_the_chunks_of_a_batch_in_withdrawal_order() {
        let mut env = TestEnvironment::new();
        let token = env.create_light_account();
        env.utility_context_at(token, |context| {
            let address = context.this_address();
            let mut slots = BoundedVec::new();
            // Three withdrawals of 3, 1 and 6 chunks. Chunk `n` of the batch holds `n`.
            let mut chunk = 0;
            for count in [3, 1, 6] {
                let slot = next_recovery_chunks_slot();
                slots.push(slot);
                let chunks = CapsuleArray::at(address, slot, AztecAddress::zero());
                for _ in 0..count {
                    chunks.push([chunk; MAX_EVENT_SERIALIZED_LEN]);
                    chunk += 1;
                }
            }

            let (first, more_after_first) = get_recovery_chunk_page(address, slots, 0);
            assert_eq(first.len(), BATCH_RECOVERY_CHUNKS_PER_CALL);
            assert(more_after_first);
            let (second, more_after_second) = get_recovery_chunk_page(address, slots, first.len());
            assert_eq(second.len(), 2);
            assert(!more_after_second);
            for i in 0..first.len() {
                assert_eq(first.get(i)[0], i as Field);
            }
            for i in 0..second.len() {
                assert_eq(second.get(i)[0], (first.len() + i) as Field);
            }
        });
    }

    #[test(should_fail_with = "Recovery chunks of withdrawal 1 are missing")]
    unconstrained fn rejects_a_batch_withdrawal_without_chunks() {
        let mut env = TestEnvironment::new();
        let token = env.create_light_account();
        env.utility_context_at(token, |context| {
            let address = context.this_address();
            let first_slot = next_recovery_chunks_slot();
            CapsuleArray::at(address, first_slot, AztecAddress::zero()).push([1; MAX_EVENT_SERIALIZED_LEN]);
            let slots = BoundedVec::from_array([first_slot, next_recovery_chunks_slot()]);
            let _ = get_recovery_chunk_page(address, slots, 0);
        });
    }
}
