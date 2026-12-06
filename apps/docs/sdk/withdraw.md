# Withdraw

Withdrawing is two steps: burn on L2, then finalise on L1 once the burn is proven.

## 1. Burn on L2

```ts
import { EthAddress } from '@aztec/aztec.js/addresses';

const { receipt } = await l2.submit({ wallet, node, paymentMethod }, alice.address, {
  contract: token,
  signer,
  operations: [
    {
      kind: 'withdraw',
      from: alice.address,
      l1Recipient: EthAddress.fromString('0x...'),
      amount: 100n * 10n ** 18n,
      processorTip: 1n * 10n ** 18n, // pays whoever finalises on L1; 0n if you'll do it yourself
      proverTip: 0n,
    },
  ],
  resolveSpendMetadata,
});
const burnTxHash = receipt.txHash;
```

The token emits an L2 to L1 message and publishes the withdrawal, including the enclave's signature, in a log. Anyone can finalise it from the transaction hash alone. The recipient gets `amount - processorTip - proverTip`.

## 2. Finalise on L1

### Let a relayer do it

Set a `processorTip` that covers a relayer's costs. A [relayer](/relayer/) finalises the withdrawal through the Reward Pool once the epoch is proven. You don't need to do anything else.

### Or do it yourself

With `processorTip: 0n`, wait until the burn is proven, then:

```ts
import { waitForProven } from '@aztec/aztec.js/contracts';
import { RollupContract } from '@aztec/ethereum/contracts/rollup';

const burn = await node.getTxReceipt(burnTxHash);
await waitForProven(node, burn, { provenTimeout: 60 * 60 });

const block = await node.getBlock(burn.blockNumber!);
const rollup = new RollupContract(l1Client, nodeInfo.l1ContractAddresses.rollupAddress.toString());
const archiveRoot = await rollup.archiveAt(block!.checkpointNumber);

const { txHash } = await l1.withdrawPublished(
  { portal, node, signer, l2Token: token.address },
  { txHash: burnTxHash, archiveRoot, withdrawalIndex: 0 },
  { waitForReceipt: true },
);
```

`withdrawPublished` reads the published withdrawal from the burn transaction, builds the outbox witness, asks the enclave for the L1 co-signature and calls `OxidePortal.withdraw`. `withdrawalIndex` picks one withdrawal when the burn emitted several.

If you still hold the `tokenOperation` returned by `submit`, `l1.withdraw(ctx, { initiation, archiveRoot, withdrawalIndex })` does the same without re-reading the log.

::: warning Processor tips and direct calls
`OxidePortal.withdraw` rejects a non-zero `processorTip`. Tipped withdrawals can only be finalised through the Reward Pool's `processWithdrawals`, which is permissionless. If no relayer picks yours up, build the request with `buildProcessWithdrawalRequest` from `@oxide/oxide-client/atlatl/index.js` and submit it to the Pool yourself. You collect your own tip.
:::

::: info Timing
L1 can only finalise once the epoch containing the burn is proven. On testnet that takes from minutes to about an hour.
:::
