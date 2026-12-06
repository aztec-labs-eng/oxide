# API reference

## `@oxide/oxide-client/l1_operations.js`

| Function | Purpose |
| --- | --- |
| `deposit(portal, { recipient, amount, sharedSecretSalt }, options?)` | Compute the recipient commitment and call `OxidePortal.deposit`. Returns the decoded `Deposit` event when `waitForReceipt` is set. |
| `withdraw(ctx, { withdrawal, archiveRoot?, relayerPayload }, options?)` | Finalize a withdrawal on L1 |
| `refundFrozenNotes(ctx, { executorCall, notesToRefund, owner, resolveSpendMetadata, migrationSignature })` | Refund unspent notes |
| `refundFrozenDeposits(ctx, { executorCall, l2Recipient, l2RecipientMasterNullifierHidingKey, deposits, migrationSignature })` | Refund deposits that reached L2 and were not spent |
| `refundUnprocessedDeposit(ctx, { executorCall, amount, sharedSecretSalt, l2Recipient, l2RecipientMasterNullifierHidingKey, messageLeafIndex, migrationSignature })` | Refund a deposit that never left the L1 inbox |

`ctx` is `L1SubmitContext`: `{ portal: OxidePortalContract, chain: ChainDataSource, signer: RegisteredTeeSigner, l2Token: AztecAddress }`. `options` is `{ waitForReceipt?: boolean }`.

## `@oxide/oxide-client/l2_operations.js`

| Export | Purpose |
| --- | --- |
| `submit(ctx, from, { contract, signer, operations, resolveSpendMetadata?, teeUnsignedInteractions? })` | Simulate, sign, prove and send a batch of transfers and withdrawal initiations |
| `TransferOperation`, `WithdrawOperation` | The operation shapes |

## Other `@oxide/oxide-client` modules

| Export | Module | Purpose |
| --- | --- | --- |
| `FleetSigner` | `fleet_signer.js` | Checked, sealed client for an enclave fleet |
| `registerOxideToken`, `publishAndLockOxideToken`, `predictOxideTokenInstance` | `token.js` | Register, deploy or predict the L2 token from its immutables |
| `buildSpendMetadata` | `spend_metadata.js` | Owner preimage and keys of a Schnorr account, for a spent note |
| `signMigration`, `signMigrationOf` | `sign_migration.js` | The owner's signature for refunds |
| `getRefundableFrozenNotes` | `frozen_notes.js` | An owner's notes that can be refunded after a freeze |
| `classifyDepositRefund` | `deposit_refund_eligibility.js` | Tell which refund a deposit needs |
| `recoverWithdrawals` | `withdrawal_recovery.js` | Find an owner's withdrawals from its private events |
| `resolveArchive`, `resolveFreezeArchive` | `archive_ref.js` | Resolve an archive root to the checkpoint and block that witness it |

## `@oxide/oxide-lib`

| Export | Module | Purpose |
| --- | --- | --- |
| `computeRecipientCommitment(sharedSecretSalt, recipient)` | `recipient_commitment.js` | The deposit's recipient commitment |
| `getUserPayloadHash` | `content_hash.js` | The hash of an executor payload |
| `TeeSigner`, `TokenOperation`, `TEEMetadata` | `types.js` | Core protocol types |

Source: [`yarn-project/oxide-client`](https://github.com/aztec-labs-eng/oxide/tree/main/yarn-project/oxide-client), [`yarn-project/oxide-lib`](https://github.com/aztec-labs-eng/oxide/tree/main/yarn-project/oxide-lib).
