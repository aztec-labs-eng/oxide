# Withdraw

A withdrawal has two steps: initiation on L2, then finalization on L1 when a proven checkpoint covers the initiation.

## 1. Initiate on L2

A withdrawal names an [executor](/contracts/l1#receive-a-withdrawal-write-an-executor) and a user payload in the format of that executor:

```ts
const { withdrawals } = await l2.submit({ wallet, chain: node }, alice.address, {
  contract: token,
  signer,
  operations: [
    {
      kind: 'withdraw',
      from: alice.address,
      executor: EXECUTOR_ADDRESS,
      userPayload, // encoded for EXECUTOR_ADDRESS
      amount: 100n * 10n ** 18n,
      proverTip: 0n,
    },
  ],
  resolveSpendMetadata,
});
const [withdrawal] = withdrawals;
```

The token sends an L2 to L1 message for `(executor, userPayloadHash, amount, proverTip, randomness)`. `proverTip` is the part of `amount` that pays the prover whose proof first covers the withdrawal. The executor receives `amount - proverTip`.

The token also sends recovery data to the owner as private events. A wallet that is restored from its keys can find its withdrawals again with `recoverWithdrawals` from `@oxide/oxide-client/withdrawal_recovery.js`, and finalize them.

To let a relayer finalize the withdrawal, set `buildFinalizationRequestCall` on the operation. `submit` then adds the call that broadcasts the finalization request to relayers in the same transaction. Without it, only the owner can finalize, from the recovery data.

## 2. Finalize on L1

```ts
const { txHash } = await l1.withdraw(
  { portal, chain: node, signer, l2Token: token.address },
  { withdrawal, relayerPayload: Buffer.alloc(0) },
  { waitForReceipt: true },
);
```

`withdraw` checks the withdrawal against its initiation transaction, picks the latest proven archive, asks the enclave for the L1 co-signature, builds the outbox witness and calls `OxidePortal.withdraw`. It throws if the withdrawal is already finalized. Pass `archiveRoot` to anchor to another proven checkpoint that contains the initiation.

`relayerPayload` goes to the executor. Its meaning depends on the executor.

::: info Timing
L1 can finalize only after a proven checkpoint covers the initiation. A prover can submit a partial epoch proof early to earn the prover tips. See [Relayers](/relayer/#prover-tips-and-early-proofs).
:::
