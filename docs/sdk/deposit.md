# Deposit

A deposit moves tokens from L1 into a private Aztec balance. It has an L1 half and an L2 half.

## 1. Deposit on L1

```ts
import { Fr } from '@aztec-labs/aztec.js/fields';
import * as l1 from '@oxide/oxide-client/l1_operations.js';

const sharedSecretSalt = Fr.random(); // the recipient needs it

// First approve the portal for `amount` of the underlying ERC-20.
const { event } = await l1.deposit(
  portal,
  { recipient: aliceAztecAddress, amount: 1_000n * 10n ** 18n, sharedSecretSalt },
  { waitForReceipt: true },
);
const leafIndex = event!.leafIndex; // leaf of the L1 to L2 message
```

`deposit` computes the `recipientCommitment` and calls `OxidePortal.deposit`. Only the commitment goes on-chain. Give `sharedSecretSalt` and the leaf index to the recipient through a private channel.

## 2. Store the deposit on L2

When Aztec has included the L1 to L2 message, the recipient's wallet records the deposit:

```ts
await token.methods
  .store_deposit(new Fr(leafIndex), amount, aliceAztecAddress, sharedSecretSalt)
  .simulate({ from: aliceAztecAddress });
```

This is a utility call. It checks that the message exists and stores the deposit in the wallet. It sends no transaction. The deposit then counts in `balance_of`.

## 3. Spend it

There is no separate claim transaction. The next [transfer](./transfer) or [withdrawal](./withdraw) from that account spends notes and stored deposits. The enclave checks the L1 to L2 message and adds its nullifier to the operation, so a deposit can be spent only once.

::: tip
The wallet keeps stored deposits in its local store. If you rebuild the wallet, call `store_deposit` again for each deposit that is not spent.
:::

## Stealth deposits

A zk.money name resolves to a fresh deposit address. The recipient's wallet derives the address and its `shared_secret_salt`, and broadcasts a sweep when the address holds funds. After a relayer sweeps the address, the wallet reads the leaf index from the sweep and runs step 2. This flow is zk.money periphery. See [Relayers](/relayer/#deposits).
