//! Functionality for storing and loading unclaimed deposit hints from capsules.
use asserted_token_lib::content_hash::{CONSTANT_SECRET, get_claim_content_hash};
use aztec::{
    capsules::CapsuleArray,
    context::UtilityContext,
    hash::{compute_l1_to_l2_message_hash, compute_l1_to_l2_message_nullifier, compute_secret_hash},
    oracle::{
        get_l1_to_l2_membership_witness::get_l1_to_l2_membership_witness,
        nullifiers::check_nullifier_exists,
    },
    protocol::{
        address::{AztecAddress, EthAddress},
        constants::MAX_NULLIFIERS_PER_CALL,
        hash::sha256_to_field,
        merkle_tree::root::root_from_sibling_path,
        traits::{Deserialize, Serialize},
    },
};

pub global UNCLAIMED_DEPOSITS_CAPSULE_SLOT: Field =
    sha256_to_field("ASSERTED_TOKEN::UNCLAIMED_DEPOSITS".as_bytes());

/// Each claimed deposit consumes one L1 -> L2 message, which emits one nullifier, so a single call can never claim
/// more deposits than the kernel's per-call nullifier budget.
pub global MAX_DEPOSITS_PER_CALL: u32 = MAX_NULLIFIERS_PER_CALL;

// TODO: Move this as actual note to the publisher contract and import it here.
#[derive(Deserialize, Serialize)]
pub struct StealthDepositNote {
    pub message_secret: Field,
}

#[derive(Deserialize, Serialize)]
pub struct UnclaimedDeposit {
    pub inbox_index: Field,
    pub amount: u128,
    pub note: StealthDepositNote,
    // The following are stored just so that we don't need to re-derive them
    pub message_hash: Field,
    pub claim_nullifier: Field,
}

pub unconstrained fn unclaimed_deposits(
    contract_address: AztecAddress,
    recipient: AztecAddress,
) -> CapsuleArray<UnclaimedDeposit> {
    CapsuleArray::at(contract_address, UNCLAIMED_DEPOSITS_CAPSULE_SLOT, recipient)
}

pub unconstrained fn store_unclaimed_deposit(
    context: UtilityContext,
    portal: EthAddress,
    inbox_index: Field,
    amount: u128,
    recipient: AztecAddress,
    note: StealthDepositNote,
) {
    let contract_address = context.this_address();

    // We prune claimed deposits only here as this function is never expected to be invoked in a real transaction
    // simulation or execution. If that happened we would get deposits with pending nullifiers dropped which would be
    // a bug as pending nullifiers are not guaranteed to get into a block.
    prune_claimed(contract_address, recipient);

    let content_hash = get_claim_content_hash(note.message_secret, recipient, amount);
    let message_hash = compute_l1_to_l2_message_hash(
        portal,
        context.chain_id(),
        contract_address,
        context.version(),
        content_hash,
        compute_secret_hash(CONSTANT_SECRET),
        inbox_index,
    );

    // The membership-witness oracle only serves non-nullified messages so we check the nullifier first to not get
    // an incorrect error.
    let claim_nullifier = compute_l1_to_l2_message_nullifier(message_hash, CONSTANT_SECRET);
    assert(!check_nullifier_exists(claim_nullifier), "deposit already claimed");
    assert(
        !contains_inbox_index(contract_address, recipient, inbox_index),
        "deposit already stored",
    );

    let (_witness_index, sibling_path) =
        get_l1_to_l2_membership_witness(contract_address, message_hash, CONSTANT_SECRET);
    let root = root_from_sibling_path(message_hash, inbox_index, sibling_path);
    assert(
        root == context.block_header().state.l1_to_l2_message_tree.root,
        "deposit message does not exist",
    );

    unclaimed_deposits(contract_address, recipient).push(
        UnclaimedDeposit { inbox_index, amount, note, message_hash, claim_nullifier },
    );
}

/// Sum of `owner`'s recorded unclaimed deposits. Assumes the caller ran `prune_claimed` first, so
/// the reported value only counts deposits that are still consumable.
pub unconstrained fn unclaimed_balance(
    contract_address: AztecAddress,
    owner: AztecAddress,
) -> u128 {
    let deposits = unclaimed_deposits(contract_address, owner);
    let mut balance: u128 = 0;
    for i in 0..deposits.len() {
        let deposit = deposits.get(i);
        if !check_nullifier_exists(deposit.claim_nullifier) {
            balance += deposit.amount;
        }
    }
    balance
}

pub unconstrained fn contains_inbox_index(
    contract_address: AztecAddress,
    recipient: AztecAddress,
    inbox_index: Field,
) -> bool {
    let deposits = unclaimed_deposits(contract_address, recipient);
    let mut found = false;
    for i in 0..deposits.len() {
        if deposits.get(i).inbox_index == inbox_index {
            found = true;
        }
    }
    found
}

/// Selects up to `max_deposits` of unclaimed deposits whose claim nullifier does not exist yet. Stops selecting once
/// `amount` is reached.
pub unconstrained fn next_claimable_deposits(
    contract_address: AztecAddress,
    owner: AztecAddress,
    amount: u128,
    max_deposits: u32,
) -> BoundedVec<UnclaimedDeposit, MAX_DEPOSITS_PER_CALL> {
    assert(max_deposits <= MAX_DEPOSITS_PER_CALL);
    let deposits = unclaimed_deposits(contract_address, owner);
    let mut result = BoundedVec::new();
    let mut selected: u128 = 0;
    for i in 0..deposits.len() {
        if (result.len() < max_deposits) & (selected < amount) {
            let deposit = deposits.get(i);
            // Checking for nullifier existence here is generally cheap as for deposits that were spent in the current
            // transaction the following calls queries only a local cache.
            if !check_nullifier_exists(deposit.claim_nullifier) {
                result.push(deposit);
                selected += deposit.amount;
            }
        }
    }
    result
}

/// Removes every deposit from capsules that was already spent.
///
/// Warning: `check_nullifier_exists` unfortunately does not allow us to check only for settled nullifiers - it also
/// considers pending ones. Hence this is dangerous to call from a simulation or a real execution of a transaction -
/// it would drop deposits that have pending nullifiers but that does not guarantee that the pending nullifier will
/// actually make it to a block.
unconstrained fn prune_claimed(contract_address: AztecAddress, owner: AztecAddress) {
    let deposits = unclaimed_deposits(contract_address, owner);
    // Removing the current element from inside `for_each` is documented-safe for CapsuleArray.
    deposits.for_each(|index, deposit: UnclaimedDeposit| {
        if check_nullifier_exists(deposit.claim_nullifier) {
            deposits.remove(index);
        }
    });
}
