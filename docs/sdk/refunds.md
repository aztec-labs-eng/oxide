# Refunds after a freeze

When a portal is [frozen](/portal/freeze), its rollup no longer moves tokens and the portal takes no more deposits. Users recover their tokens on L1 with a proof against the frozen archive, an enclave co-signature and a migration signature. The SDK builds all three.

All refund helpers share the `L1SubmitContext`:

```ts
const ctx = { portal, chain, signer, l2Token: token.address };
```

`chain` is a node client or a [snapshot](/portal/freeze#reading-the-frozen-chain) client. The rollup can stop, and the snapshot keeps the frozen chain readable.

## Which refund

| The tokens are | Helper |
| --- | --- |
| Notes in an Aztec balance | `refundFrozenNotes` |
| A deposit that reached L2 and was not spent | `refundFrozenDeposits` |
| A deposit that was still in the L1 inbox at the freeze | `refundUnprocessedDeposit` |
| A withdrawal initiated at or before the freeze checkpoint | The normal [`withdraw`](./withdraw#_2-finalize-on-l1) |

A withdrawal initiated after the freeze checkpoint is not in the frozen archive. Its notes are still unspent there, so refund them as frozen notes. `classifyDepositRefund` from `@oxide/oxide-client/deposit_refund_eligibility.js` tells which refund a deposit needs.

## The migration signature

Each refund names an executor and a user payload, and the owner signs them:

```ts
import { signMigrationOf } from '@oxide/oxide-client/sign_migration.js';

const executorCall = { executor: EXECUTOR_ADDRESS, userPayload, relayerPayload: Buffer.alloc(0) };
const migrationSignature = await signMigrationOf(owner, executorCall);
```

The signature covers `H(executor, userPayloadHash)`. Because of this, whoever submits the refund cannot change where the tokens go. The address of the owner selects the signing mode. An account with passkeys signs with one of them (WebAuthn). An account without passkeys, such as an escrow, signs with its master fallback key (Grumpkin-Schnorr). One signature covers every refund of the owner to that executor and payload. Because of this, leaked note or deposit data is not enough to take the tokens.

## Frozen notes

```ts
import { getRefundableFrozenNotes } from '@oxide/oxide-client/frozen_notes.js';

const notes = await getRefundableFrozenNotes(portal, token, chain, owner.address, resolveSpendMetadata);
await l1.refundFrozenNotes(ctx, {
  executorCall,
  notesToRefund: notes.slice(0, 20), // up to 20 notes for each proof
  owner,
  resolveSpendMetadata,
  migrationSignature,
});
```

The circuit proves that each note is in the frozen note hash tree and that its nullifier is not in the frozen nullifier tree. The enclave checks again that each note was created by the rules. Both check that the amounts add up.

## Frozen and unprocessed deposits

`refundFrozenDeposits` refunds up to five deposits of one recipient in one proof. It takes `executorCall`, `l2Recipient` (the owner), `l2RecipientMasterNullifierHidingKey`, `deposits` (each with `amount`, `sharedSecretSalt`, `messageKey` and `messageLeafIndex`) and `migrationSignature`.

One refund pays its deposits in one transaction, so an observer can link them. Refund deposits from different L1 senders one at a time.

`refundUnprocessedDeposit` refunds one deposit. It takes `executorCall`, `amount`, `sharedSecretSalt`, `l2Recipient`, `l2RecipientMasterNullifierHidingKey`, `messageLeafIndex` and `migrationSignature`.
