# API reference

## `@oxide/oxide-client/l1_operations.js`

| Function | Purpose |
| --- | --- |
| `deposit(portal, { recipient, amount, messageSecret }, options?)` | Compute the recipient hash and call `OxidePortal.deposit`. Returns the decoded `Deposit` event when `waitForReceipt` is set. |
| `withdraw(ctx, { initiation, archiveRoot, withdrawalIndex })` | Finalise from a `submit` result. |
| `withdrawPublished(ctx, { txHash, archiveRoot, withdrawalIndex })` | Finalise from a burn transaction hash. |
| `refundWithdrawal(ctx, { initiation, withdrawalIndex })` | Freeze-epoch withdrawal, from a `submit` result. |
| `refundPublishedWithdrawal(ctx, { txHash, withdrawalIndex })` | Freeze-epoch withdrawal, from a transaction hash. |
| `refundFrozenNotes(ctx, { l1Recipient, notesToRefund, resolveSpendMetadata, processorTip? })` | Refund unspent notes. |
| `refundFrozenDeposit(ctx, { ... })` | Refund a deposit that reached L2 but was never claimed. |
| `refundUnprocessedDeposit(ctx, { ... })` | Refund a deposit that never left the L1 inbox. |

`ctx` is `L1SubmitContext`: `{ portal: OxidePortalContract, node: AztecNode, signer: TeeSigner, l2Token: AztecAddress }`. `options` is `{ waitForReceipt?: boolean }`.

## `@oxide/oxide-client/l2_operations.js`

| Function | Purpose |
| --- | --- |
| `submit(ctx, from, { contract, signer, operations, resolveSpendMetadata? })` | Simulate, sign and send a batch of transfers and withdrawals. |

## Other `@oxide/oxide-client` modules

| Export | Module | Purpose |
| --- | --- | --- |
| `RemoteTeeSigner` | `remote_signer.js` | Verified, encrypted enclave client: `connect(url, portal)` and `getAttestation(url)`. |
| `buildSpendMetadata` | `spend_metadata.js` | Owner preimage and keys for a spent note, from `(secret, salt, signingKey, creationTxHash)`. |
| `getRefundableFrozenNotes` | `frozen_notes.js` | An owner's notes that can be refunded after a freeze. |
| `fetchPublishedWithdrawals`, `extractWithdrawalMessages` | `published_withdrawal.js` | Decode published withdrawals from a transaction. |
| `registerSipaBroadcaster`, `fetchSipaNoteSecrets` | `sipa.js` | Discover stealth deposits. |
| `resolveArchive` | `archive_ref.js` | Resolve an archive root to the block that witnesses it. |
| `buildProcessWithdrawalRequest`, `buildProcessRefund*Request` | `atlatl/index.js` | Build Reward Pool requests for tipped withdrawals and refunds. |

## `@oxide/oxide-lib`

| Export | Module | Purpose |
| --- | --- | --- |
| `computeRecipientHash(messageSecret, recipient)` | `content_hash.js` | Deposit recipient hash |
| `getClaimContentHash`, `getWithdrawContentHash` | `content_hash.js` | Message content hashes |
| `TeeSigner`, `TokenOperation`, `TEEMetadata` | `types.js` | Core protocol types |

Source: [`yarn-project/oxide-client`](https://github.com/aztec-labs-eng/oxide/tree/main/yarn-project/oxide-client), [`yarn-project/oxide-lib`](https://github.com/aztec-labs-eng/oxide/tree/main/yarn-project/oxide-lib).
