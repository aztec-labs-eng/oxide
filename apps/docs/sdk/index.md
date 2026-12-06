# SDK

The Oxide SDK is a set of TypeScript packages built on [aztec.js](https://docs.aztec.network) and [viem](https://viem.sh). It covers the whole lifecycle: deposit, transfer, withdraw, and recovery after a freeze.

| Package | Contents |
| --- | --- |
| `@oxide/oxide-client` | High-level flows: `deposit`, `submit` (transfers and withdrawals), `withdraw`, the refunds, and `RemoteTeeSigner`. |
| `@oxide/oxide-lib` | Protocol primitives: types, hashes (`computeRecipientHash`), the encrypted enclave wire format and attestation checks. |
| `@oxide/l1-contracts` | Typed viem wrappers for `OxidePortal`, the Reward Pool, SIPA and the name registry. |
| `@oxide/noir-contracts.js` | Generated aztec.js bindings, including `OxideTokenContract`. |

## Install

The packages are not published to npm yet. Use them from the Oxide monorepo workspace:

```bash
git clone https://github.com/aztec-labs-eng/oxide
cd oxide
./bootstrap.sh            # builds circuits, contracts and every TypeScript package
```

Then depend on them from a package inside `yarn-project/`:

```json
{
  "dependencies": {
    "@oxide/oxide-client": "workspace:^",
    "@oxide/oxide-lib": "workspace:^",
    "@oxide/l1-contracts": "workspace:^",
    "@oxide/noir-contracts.js": "workspace:^"
  }
}
```

The SDK pins aztec.js `4.3.0`. Install the matching Aztec toolchain with `aztec-up install 4.3.0`.

Packages expose subpath imports from their `dest/` folder:

```ts
import * as l1 from '@oxide/oxide-client/l1_operations.js';
import * as l2 from '@oxide/oxide-client/l2_operations.js';
import { RemoteTeeSigner } from '@oxide/oxide-client/remote_signer.js';
import { OxidePortalContract } from '@oxide/l1-contracts';
import { OxideTokenContract } from '@oxide/noir-contracts.js/OxideToken';
```

## What you need

- An **Aztec wallet** (aztec.js `Wallet`) and an **Aztec node** client.
- An **L1 client** with an account, for deposits and for finalising withdrawals yourself.
- The **deployment addresses**: portal, L2 token and an enclave URL. These are published per version in the environment's env registry.
- The **owner's key material** for any account that spends: secret key, salt and signing key. The enclave authorises spends from the nullifier hiding key, so the SDK needs them to build spend metadata.

## Walkthrough

1. [Connect to an enclave](./signer)
2. [Deposit](./deposit)
3. [Transfer](./transfer)
4. [Withdraw](./withdraw)
5. [Refunds after a freeze](./refunds)

The [`@oxide/scripts`](https://github.com/aztec-labs-eng/oxide/tree/main/yarn-project/scripts) package runs these flows end to end and is the most complete working example.
