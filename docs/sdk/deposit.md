# Deposit

A deposit moves tokens from L1 into a private Aztec balance. It has an L1 half and an L2 half.

## 1. Deposit on L1

```ts
import { Fr } from '@aztec/aztec.js/fields';
import * as l1 from '@oxide/oxide-client/l1_operations.js';

const messageSecret = Fr.random(); // keep this: the recipient needs it to claim

// Approve the portal for `amount` of the underlying ERC-20 first.
const { event } = await l1.deposit(
  portal,
  { recipient: aliceAztecAddress, amount: 1_000n * 10n ** 18n, messageSecret },
  { waitForReceipt: true },
);

const inboxIndex = event!.index; // L1 to L2 message leaf index
```

`deposit` computes the `recipientHash` and calls `OxidePortal.deposit`. Only the hash goes on-chain. Hand `messageSecret` and `inboxIndex` to the recipient over a private channel. With stealth deposits, the resolver delivers `messageSecret` to the recipient as an encrypted note on the SIPA broadcaster.

## 2. Register the deposit on L2

Once Aztec has included the L1 to L2 message (usually a few minutes), the recipient tells their wallet about the deposit:

```ts
import { OxideTokenContract } from '@oxide/noir-contracts.js/OxideToken';

const token = await OxideTokenContract.at(L2_TOKEN_ADDRESS, wallet);
await token.methods
  .store_unclaimed_deposit(new Fr(inboxIndex), amount, aliceAztecAddress, { message_secret: messageSecret })
  .simulate({ from: aliceAztecAddress });
```

This is a utility call. It checks the message exists and stores the claim locally in the wallet. No transaction is sent. The deposit now counts towards `balance_of_private`.

## 3. Claim lazily

There is no separate claim transaction. The next [transfer](./transfer) or [withdrawal](./withdraw) from that account spends notes first and claims unclaimed deposits to cover any shortfall. The enclave verifies the L1 to L2 message and adds its nullifier to the operation, so a deposit can only be claimed once.

::: tip
The wallet keeps its claim record in its local store. If the wallet is rebuilt from scratch, call `store_unclaimed_deposit` again for deposits that haven't been spent. Already-claimed deposits are rejected, so replaying is safe.
:::

## Stealth deposits

To receive without sharing `messageSecret` yourself, register a name with a resolver. Senders then [pay to a SIPA](/contracts/l1#deposit-without-knowing-the-recipient-stealth-addresses) and a relayer sweeps it. Discover your deposits with `registerSipaBroadcaster` and `fetchSipaNoteSecrets` from `@oxide/oxide-client/sipa.js`, read each SIPA's `Sweep` event for the leaf index and amount, then run step 2.
