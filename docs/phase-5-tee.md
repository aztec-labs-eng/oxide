# Phase 5 - `TEE` class

This is the original design/reference document for the TEE surface.

Use [`../TODO.md`](../TODO.md) for the current remaining work. The reference
sketches below are useful for intent, but parts of the checked-in
implementation have moved beyond this document. There is no separate Phase 6
doc anymore; the remaining hardening work lives directly in `TODO.md`.

Add an off-chain `TEE` class that captures the final intended API and digest shape.

## Scope

- define request / response shapes
- define digest builders
- define the off-chain checks and outputs the bridge will later rely on

## Deliverable

- the class uses trusted local data at first
- no real attestation verification
- no real signer registry enforcement
- no finalized-root dependency needed for the first pass

## Reference - TEE deposit (`breakfestTee`)

```typescript file="TEE deposit"
function breakfestTee(
    recipient: AztecAdress,
    amount: u128,
    shared_secret: Field,
    message_leaf_index: Field,
    extras: {
        inbox_merkle_path,
    },
    config: Config
) {
    const recipient_hash = compute_stealth_recipient_hash(
        config.portal,
        compute_stealth_tag(shared_secret, recipient),
        config.l1_chain_id,
    );

    const content_hash = get_claim_content_hash(recipient_hash, amount);

    const message_hash = compute_l1_to_l2_message_hash(
        config.portal_l1_address,
        config.l1_chain_id,
        config.portal_l2_address,
        config.version,
        content_hash,
        CONSTANT_SECRET_HASH,
        message_leaf_index
    );
    const nullifier = compute_l1_to_l2_message_nullifier(message_hash, 0);

    const height = 10;
    const checkpoint_tree_size = 2 ** height;
    const checkpoint_number = 1 + message_leaf_index / checkpoint_tree_size;
    const subtree_index = message_leaf_index % checkpoint_tree_size;

    if (extras.inbox_merkle_path.length != height) {
        throw new Error("Invalid path length");
    }

    const root = await config.inbox.read.getRoot([checkpoint_number], {
        blockTag: "finalized",
    });

    const derivedRoot = await computeRootFromSiblingPath(
        message_hash,
        extras.inbox_merkle_path,
        Number(subtree_index),
        async (left, right) => sha256Trunc(Buffer.concat([left, right])),
    );

    if (!root.equals(derivedRoot)) {
        throw new Error("Invalid root");
    }

    const note = new Note({...});
    const unique_siloed_note = Magic(note);

    const requiredNullifiers = [nullifier];
    const validNotes = [unique_siloed_note];
    const l2BlockHash = L2Node.getBlock("latest").hash;

    const depositDigest = sha256({
        l2BlockHash,
        required_nullifiers: requiredNullifiers,
        notes: validNotes,
        token_address: config.token_address,
        l1_portal: config.l1_portal,
        chainid: config.chainid,
        version: config.version,
    });

    const tee_sig = signer.sign(depositDigest);

    return {
        l2BlockHash,
        depositDigest,
        tee_sig,
        requiredNullifiers,
        validNotes,
        notes_hash: sha256ToField(validNotes),
        exits_hash: sha256ToField([]),
    };
}
```

## Reference - TEE withdrawal initiation (`afternoonTee`)

```typescript file="TEE withdrawal initiation"
function afternoonTee(
    notes_to_exit: NotePreimage[],
    change_note: NotePreimage | null,
    change_note_index: Fr | null,
    nsk_m: PrivateKey,
    pub_keys: PublicKeys,
    firstNullifier: Fr,
    l1_recipient: EthAddress,
    exit_amount: u128,
    config: Config,
) {
    const requiredNullifiers = [];
    let inAmount = 0n;

    for (const note of notes_to_exit) {
        // assert wellformed (using Alvaro tricks from transfers)
        requiredNullifiers.push(ComputeNullifier(note, nsk_m));
        inAmount += note.amount;
    }

    const validNotes =
        change_note == null
            ? []
            : [ComputeUniqueNoteHash(change_note, firstNullifier, change_note_index)];

    const changeAmount = change_note == null ? 0n : change_note.amount;
    const outAmount = changeAmount + exit_amount;

    if (inAmount != outAmount) {
        throw new Error("Value conservation failed");
    }

    const message_hash = compute_l2_to_l1_message_hash(
        config.portal_l1_address,
        get_withdraw_content_hash(l1_recipient, exit_amount),
    );

    const validExits = [message_hash];
    const l2BlockHash = L2Node.getBlock("latest").hash;

    const withdrawalDigest = sha256({
        l2BlockHash,
        required_nullifiers: requiredNullifiers,
        notes: validNotes,
        validExits,
        token_address: config.token_address,
        l1_portal: config.l1_portal,
        chainid: config.chainid,
        version: config.version,
    });

    const tee_sig = signer.sign(withdrawalDigest);

    return {
        l2BlockHash,
        withdrawalDigest,
        tee_sig,
        notes_hash: sha256ToField(validNotes),
        exits_hash: sha256ToField(validExits),
        requiredNullifiers,
        validNotes,
    };
}
```

## Reference - TEE withdrawal finalization (`eveningTee`)

```typescript file="TEE withdrawal finalization"
function eveningTee(
    recipient: EthAddress,
    amount: u128,
    epochNumber: Bigint,
    leafIndex: Bigint,
    path: Bigint[],
    tx_hash: TxHash,
    requiredNullifiers: Fr[],
    validNotes: Fr[], // [] if no change note
    initiationL2BlockHash: Fr,
    initiation_tee_sig: Signature,
    config: Config,
) {
    const message_hash = compute_l2_to_l1_message_hash(
        config.portal_l1_address,
        get_withdraw_content_hash(recipient, amount),
    );

    const validExits = [message_hash];

    // Request to L2
    const tx = await L2Node.getTxEffect(tx_hash);

    // The old initiation must be anchored to surviving L2 history.
    if (!(await L2Node.isAncestor(initiationL2BlockHash, tx.blockHash))) {
        throw new Error("Initiation L2 block is not on the canonical chain");
    }

    for (const nullifier of requiredNullifiers) {
        if (!tx.nullifiers.contains(nullifier)) {
            throw new Error("Missing required nullifier");
        }
    }

    for (const note of validNotes) {
        if (!tx.notes.contains(note)) {
            throw new Error("Missing approved note");
        }
    }

    const oxideBindings = tx.publicLogs.filter(log => isOxideBinding(log));
    if (oxideBindings.length != 1) {
        throw new Error("Expected exactly one OxideBinding");
    }

    const [binding] = oxideBindings;
    const notes_hash = hashFrArray(validNotes);
    const exits_hash = hashFrArray(validExits);

    if (binding.notes_hash != notes_hash) {
        throw new Error("Invalid notes binding");
    }
    if (binding.exits_hash != exits_hash) {
        throw new Error("Invalid exits binding");
    }

    const withdrawal_digest = sha256({
        l2BlockHash: initiationL2BlockHash,
        required_nullifiers: requiredNullifiers,
        notes: validNotes,
        validExits,
        token_address: config.token_address,
        l1_portal: config.l1_portal,
        chainid: config.chainid,
        version: config.version,
    });

    const withdrawal_digest_signer = initiation_tee_sig.recover(
        withdrawal_digest,
    );

    const finalized_block = await L1Node.getBlock({ blockTag: "finalized" });

    if (!(await config.teeRegistry.read.isRegisteredTee(
        [withdrawal_digest_signer],
        { blockNumber: finalized_block.number },
    ))) {
        throw new Error("Unregistered signer");
    }

    if (await config.portal.read.$isWithdrawalSpent(
        [withdrawal_digest],
        { blockNumber: finalized_block.number },
    )) {
        throw new Error("Already spent");
    }

    const root = await config.outbox.read.getRoot([epochNumber], {
        blockNumber: finalized_block.number,
    });

    const derivedRoot = await computeRootFromSiblingPath(
        message_hash,
        path,
        Number(leafIndex),
        async (left, right) => sha256Trunc(Buffer.concat([left, right])),
    );

    if (!root.equals(derivedRoot)) {
        throw new Error("Invalid outbox root");
    }

    const digest = sha256({
        withdrawal_digest,
        l1BlockNumber: finalized_block.number,
        l1BlockHash: finalized_block.hash,
        message_hash,
        epochNumber,
        leafIndex,
    });

    const signature = signer.sign(digest);

    return {
        signature,
        l1BlockNumber: finalized_block.number,
    };
}
```
