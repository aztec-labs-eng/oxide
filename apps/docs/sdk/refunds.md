# Refunds after a freeze

If the portal is [frozen](/portal/freeze), Aztec can no longer be used to move tokens and the portal stops taking deposits. Users recover directly from L1 with a proof against the frozen archive and an enclave co-signature. The SDK builds both.

All refund helpers share the `L1SubmitContext`:

```ts
const ctx = { portal, node, signer, l2Token: token.address };
```

`refundFrozenNotes`, `refundFrozenDeposit` and `refundUnprocessedDeposit` take an optional `processorTip`, default `0n`. Direct calls must use `0n`. A non-zero tip only works when the refund is submitted through the Reward Pool. Freeze-epoch withdrawals keep the tips set when they were burned.

## Which refund do I need?

| Your tokens are | Helper |
| --- | --- |
| Notes in your Aztec balance | `refundFrozenNotes` |
| A deposit that reached L2 but was never claimed | `refundFrozenDeposit` |
| A deposit still in the L1 inbox when the portal froze | `refundUnprocessedDeposit` |
| A withdrawal burned in the freeze epoch but not finalised | `refundPublishedWithdrawal` (or `refundWithdrawal`) |

Withdrawals from epochs before the freeze epoch still finalise through the normal [`withdrawPublished`](./withdraw). Burns after the frozen checkpoint aren't in the frozen archive, so their notes are still unspent there: refund them as frozen notes.

## Frozen notes

```ts
import { getRefundableFrozenNotes } from '@oxide/oxide-client/frozen_notes.js';

const notes = await getRefundableFrozenNotes(portal, token, alice.address, resolveSpendMetadata);
await l1.refundFrozenNotes(ctx, {
  l1Recipient,
  notesToRefund: notes.slice(0, 10), // up to 10 notes per proof
  resolveSpendMetadata,
});
```

The circuit proves each note is in the frozen note hash tree and that its nullifier isn't. The enclave re-checks that each note was validly created. Both check that the amounts add up.

## Frozen or unprocessed deposits

```ts
await l1.refundFrozenDeposit(ctx, {
  l1Recipient,
  amount,
  messageSecret,
  l2Recipient: alice.address,
  l2RecipientAddressPreimage: alice.completeAddress,
  l2RecipientMasterTaggingSecretKey: alice.taggingSecretKey,
  messageKey,        // from the Deposit event
  messageLeafIndex,  // from the Deposit event
});
```

`refundUnprocessedDeposit` takes the same fields, with `inboxSiblingPath` (the deposit's membership path in the L1 inbox) in place of `messageKey`.

## Second factor

The three proof-based refunds carry a signature from the owner's tagging key over `(message, l1Recipient, processorTip)`. Leaking a deposit's `messageSecret` or a note's contents isn't enough to steal it, and someone you hand a prepared refund to can't change the destination or raise the tip.
