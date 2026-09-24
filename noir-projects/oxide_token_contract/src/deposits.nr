//! Unspent deposit hints, kept in the PXE fact store.
//!
//! Every recorded deposit is one fact collection, scoped to its recipient and identified by the deposit's inbox
//! index. The collection holds a non-retractable fact with the deposit itself, and, once the deposit's nullifier is
//! seen in the tree, a retractable fact marking it spent. The spent fact's origin is the block that included the
//! nullifier, so if a reorg drops the spend PXE retracts the spent fact, which makes the deposit selectable again.
//! Once that block is finalized the spend can no longer be reorged and the whole collection is deleted.
//!
//! Spent-tracking happens only during sync, never during execution. A transaction simulation persists its store
//! writes like any other job, so a fact recorded while executing a spend would outlive a transaction that is never
//! sent. Sync runs before every execution at the same anchor block, so readers can rely on the spent facts being
//! current.
use aztec::{
    context::UtilityContext,
    ephemeral::EphemeralArray,
    facts::{
        delete_fact_collection, Fact, FactCollection, get_fact_collection, get_fact_collections_by_type,
        record_non_retractable_fact, record_retractable_fact,
    },
    keys::getters::{get_nhk_app, get_public_keys},
    oracle::{
        get_l1_to_l2_membership_witness::{get_l1_to_l2_membership_witness, UnsiloedNullifier},
        nullifiers::{check_nullifier_exists, get_nullifier_statuses, is_nullifier_pending},
    },
    protocol::{
        address::{AztecAddress, EthAddress},
        constants::MAX_NULLIFIERS_PER_CALL,
        hash::sha256_to_field,
        merkle_tree::root::root_from_sibling_path,
        traits::{Deserialize, Serialize},
    },
};
use oxide_token_lib::deposit_message_hashing::{compute_deposit_message_hash, compute_deposit_message_nullifier};

pub global DEPOSIT_FACT_COLLECTION_TYPE_ID: Field = sha256_to_field("OXIDE_TOKEN::DEPOSIT".as_bytes());

global DEPOSIT_RECORDED_FACT_TYPE_ID: Field = 1;
global DEPOSIT_SPENT_FACT_TYPE_ID: Field = 2;

/// Each spent deposit consumes one L1 -> L2 message, which emits one nullifier, so a single call can never spend more
/// deposits than the kernel's per-call nullifier budget.
pub global MAX_DEPOSITS_PER_CALL: u32 = MAX_NULLIFIERS_PER_CALL;

#[derive(Deserialize, Serialize)]
pub struct Deposit {
    pub inbox_index: Field,
    pub amount: u128,
    pub shared_secret_salt: Field,
    // The following values are stored just so that we don't waste time to re-deriving them
    pub message_hash: Field,
    pub nullifier: Field,
}

/// Verifies that `inbox_index` holds an unspent deposit message for `recipient` and records it as a spendable hint.
///
/// Fails if the deposit is already spent, already recorded, or not yet in the synced L1 -> L2 message tree.
pub unconstrained fn store_deposit(
    context: UtilityContext,
    portal: EthAddress,
    inbox_index: Field,
    amount: u128,
    recipient: AztecAddress,
    shared_secret_salt: Field,
) {
    let contract_address = context.this_address();

    let message_hash = compute_deposit_message_hash(
        portal,
        context.chain_id(),
        contract_address,
        context.version(),
        shared_secret_salt,
        recipient,
        amount,
        inbox_index,
    );

    // The membership-witness oracle only serves non-nullified messages so we check the nullifier first to not get
    // an incorrect error.
    let nhk_app = get_nhk_app(get_public_keys(recipient).npk_m_hash);
    let inner_nullifier = compute_deposit_message_nullifier(message_hash, nhk_app);
    assert(!check_nullifier_exists(inner_nullifier), "deposit already spent");
    assert(
        get_fact_collection(
            contract_address,
            recipient,
            DEPOSIT_FACT_COLLECTION_TYPE_ID,
            inbox_index,
        )
            .is_none(),
        "deposit already stored",
    );

    let (_witness_index, sibling_path) = get_l1_to_l2_membership_witness(
        message_hash,
        Option::some(
            UnsiloedNullifier { contract_address, nullifier: inner_nullifier },
        ),
    );
    let root = root_from_sibling_path(message_hash, inbox_index, sibling_path);
    assert(root == context.block_header().state.l1_to_l2_message_tree.root, "deposit message does not exist");

    let deposit = Deposit { inbox_index, amount, shared_secret_salt, message_hash, nullifier: inner_nullifier };
    let fields = deposit.serialize();
    let payload: EphemeralArray<Field> = EphemeralArray::empty();
    for i in 0..fields.len() {
        payload.push(fields[i]);
    }
    record_non_retractable_fact(
        contract_address,
        recipient,
        DEPOSIT_FACT_COLLECTION_TYPE_ID,
        inbox_index,
        DEPOSIT_RECORDED_FACT_TYPE_ID,
        payload,
    );
}

/// Sync-time maintenance of `owner`'s deposit hints: marks deposits whose nullifier is in the tree as spent, and
/// forgets deposits whose spend can no longer be reorged.
///
/// Must run before any execution that reads the hints at the same anchor block, so that a spent fact retracted by a
/// reorg is re-evaluated before the deposit can be selected again.
pub unconstrained fn sync_deposits(contract_address: AztecAddress, owner: AztecAddress) {
    let collections = get_fact_collections_by_type(contract_address, owner, DEPOSIT_FACT_COLLECTION_TYPE_ID);

    let unspent: EphemeralArray<FactCollection> = EphemeralArray::empty();
    for i in 0..collections.len() {
        let collection = collections.get(i);
        let maybe_spent = spent_fact(collection);
        if maybe_spent.is_none() {
            unspent.push(collection);
        } else if maybe_spent.unwrap().origin_block.unwrap().block_state.is_finalized() {
            delete_fact_collection(
                contract_address,
                owner,
                DEPOSIT_FACT_COLLECTION_TYPE_ID,
                collection.fact_collection_id,
            );
        }
    }

    let nullifiers = unspent.map(|collection: FactCollection| recorded_deposit(collection).nullifier);
    let statuses = get_nullifier_statuses(nullifiers);
    for i in 0..unspent.len() {
        let status = statuses.get(i);
        if status.exists {
            let nullifier = nullifiers.get(i);
            // Sync runs outside of any transaction, so there are pending nullifiers - if they exist they must be
            // settled.
            let spent_at = status.origin_block.expect(f"deposit nullifier {nullifier} exists but is not in a block");
            let empty_payload: EphemeralArray<Field> = EphemeralArray::empty();
            record_retractable_fact(
                contract_address,
                owner,
                DEPOSIT_FACT_COLLECTION_TYPE_ID,
                unspent.get(i).fact_collection_id,
                DEPOSIT_SPENT_FACT_TYPE_ID,
                empty_payload,
                spent_at,
            );
        }
    }
}

/// Sum of `owner`'s recorded unspent deposits.
pub unconstrained fn balance(contract_address: AztecAddress, owner: AztecAddress) -> u128 {
    let deposits = unspent_deposits(contract_address, owner);
    let mut balance: u128 = 0;
    for i in 0..deposits.len() {
        balance += deposits.get(i).amount;
    }
    balance
}

/// Selects up to `max_deposits` unspent deposits, in ascending inbox index order, stopping once `amount` is reached.
///
/// Only callable from private execution: it consults the transaction's pending nullifiers so that a deposit consumed
/// by an earlier call of the same transaction is not selected twice.
pub unconstrained fn next_deposits(
    contract_address: AztecAddress,
    owner: AztecAddress,
    amount: u128,
    max_deposits: u32,
) -> BoundedVec<Deposit, MAX_DEPOSITS_PER_CALL> {
    assert(max_deposits <= MAX_DEPOSITS_PER_CALL);
    let deposits = unspent_deposits(contract_address, owner);
    let mut result = BoundedVec::new();
    let mut selected: u128 = 0;
    for i in 0..deposits.len() {
        if (result.len() < max_deposits) & (selected < amount) {
            let deposit = deposits.get(i);
            if !is_nullifier_pending(deposit.nullifier, contract_address) {
                result.push(deposit);
                selected += deposit.amount;
            }
        }
    }
    result
}

/// Recorded deposits whose spend has not been observed at the synced anchor block, in ascending inbox index order.
unconstrained fn unspent_deposits(contract_address: AztecAddress, owner: AztecAddress) -> EphemeralArray<Deposit> {
    get_fact_collections_by_type(contract_address, owner, DEPOSIT_FACT_COLLECTION_TYPE_ID)
        .filter(|collection: FactCollection| spent_fact(collection).is_none())
        .map(|collection: FactCollection| recorded_deposit(collection))
}

unconstrained fn recorded_deposit(collection: FactCollection) -> Deposit {
    let fact = collection.facts.find(|f: Fact| f.fact_type_id == DEPOSIT_RECORDED_FACT_TYPE_ID).unwrap();
    let mut fields = [0; <Deposit as Deserialize>::N];
    for i in 0..fields.len() {
        fields[i] = fact.payload.get(i);
    }
    Deposit::deserialize(fields)
}

unconstrained fn spent_fact(collection: FactCollection) -> Option<Fact> {
    collection.facts.find(|f: Fact| f.fact_type_id == DEPOSIT_SPENT_FACT_TYPE_ID)
}
