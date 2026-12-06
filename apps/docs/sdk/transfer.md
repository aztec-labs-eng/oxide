# Transfer

`submit` runs a batch of transfers and withdrawals from one sender as a single Aztec transaction, with enclave signatures.

```ts
import * as l2 from '@oxide/oxide-client/l2_operations.js';
import { buildSpendMetadata } from '@oxide/oxide-client/spend_metadata.js';

const { receipt } = await l2.submit({ wallet, node, paymentMethod }, alice.address, {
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

`buildSpendMetadata` assumes a Schnorr account. For other account contracts, return the same `SpendMetadata` shape (address preimage, nullifier hiding key, tagging key, creation tx hash) yourself.

## What `submit` does

1. **Simulates** `[reset_randomness_index, ...operations]` and reads the token's off-chain effects: notes spent, notes created, deposits claimed and withdrawals.
2. **Collects proofs** from the node: inclusion proofs for claimed deposits, and for every spent note the effects of its creating transaction, the ancestry proofs and the signer's registration.
3. **Asks the enclave** to sign the operation.
4. **Sends** `[reset_randomness_index, ...operations, publish_da]` with the signatures attached as capsules and strict mode on.

Note randomness is derived from a per-submission seed, so the real transaction creates exactly the notes the enclave signed.

## Arguments

| Field | |
| --- | --- |
| `ctx.wallet`, `ctx.node` | aztec.js wallet and node client |
| `ctx.paymentMethod` | Optional fee payment method. Omit it to pay from the sender's fee juice. |
| `from` | Sender. Every operation's `from` must equal it. |
| `contract` | `OxideTokenContract` instance |
| `signer` | A [`TeeSigner`](./signer) |
| `operations` | `{ kind: 'transfer', from, to, amount }` or `{ kind: 'withdraw', from, l1Recipient, amount, processorTip, proverTip }` |
| `resolveSpendMetadata` | Returns the owner's address preimage and keys for a spent note. Only needed when notes are spent. A batch funded entirely by deposits can omit it. |

It returns `{ receipt, tokenOperation, signOutput }`. Keep `tokenOperation` if you plan to finalise a withdrawal from it.

## Limits

- Each transfer and each created note is capped at the [per-transaction cap](/supported-assets#limits).
- Amounts are in base units (`bigint`).
- Recipients' wallets check incoming notes against the published validity conditions before counting them.
