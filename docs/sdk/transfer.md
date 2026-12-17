# Transfer

`submit` can run a batch of transfers and withdrawal initiations from one sender as one Aztec transaction. It also gets the enclave signatures for the transaction.

```ts
import * as l2 from '@oxide/oxide-client/l2_operations.js';
import { buildSpendMetadata } from '@oxide/oxide-client/spend_metadata.js';

const { receipt } = await l2.submit({ wallet, chain: node }, alice.address, {
  contract: token,
  signer,
  operations: [{ kind: 'transfer', from: alice.address, to: bob.address, amount: 250n * 10n ** 18n }],
  resolveSpendMetadata: nullified =>
    buildSpendMetadata({
      secret: alice.secret,
      salt: alice.salt,
      signingKey: alice.signingKey,
      creationTxHash: nullified.creationTxHash,
    }),
});
```

`buildSpendMetadata` assumes a Schnorr account. For another account contract, return the same `SpendMetadata` shape yourself: the owner's address preimage, the master nullifier hiding key and the creation transaction hash.

## What `submit` does

1. It simulates the operations and reads the token's off-chain effects: the notes spent, the notes created, the deposits spent and the withdrawals.
2. It collects proofs from the chain data source: inclusion proofs for spent deposits and, for each spent note, the effects of its creating transaction, the ancestry proofs and the signer's registration proof.
3. It asks the enclave to sign the operation.
4. It proves and sends the same calls, plus `publish_da`, with the signatures attached as capsules and strict mode on.

Note randomness comes from a seed for each submission, so the real transaction creates the notes that the enclave signed.

## Arguments

| Field | |
| --- | --- |
| `ctx.wallet` | aztec.js wallet |
| `ctx.chain` | Chain data source: an Aztec node client |
| `ctx.paymentMethod` | Optional fee payment method. Without it, the sender pays from its own fee juice. |
| `from` | The sender. It sends the transaction. |
| `contract` | The `OxideTokenContract` |
| `signer` | A [`RegisteredTeeSigner`](./signer), for example a `FleetSigner` |
| `operations` | `{ kind: 'transfer', from, to, amount, meta? }` or a [`withdraw` operation](./withdraw) |
| `resolveSpendMetadata` | Returns the owner's address preimage and keys for a spent note. A batch that spends only deposits can leave it out. |
| `teeUnsignedInteractions` | Optional calls after the operations that the enclave does not sign, for example a broadcast to relayers |

An operation's `from` can differ from the sender. `submit` then adds an authwit from `from`.

`submit` returns `{ receipt, tokenOperation, signOutput, withdrawals }`. `withdrawals` lists the withdrawals of the transaction, ready to [finalize](./withdraw#_2-finalize-on-l1).

## Limits

- Each transfer and each note is capped at the token's `max_note_amount`, which equals the portal's [per-transaction cap](/supported-assets#limits).
- Amounts are in base units, as `bigint`.
- The recipient's wallet checks incoming notes against the published validity conditions before it counts them.
