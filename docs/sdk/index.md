# SDK

The Oxide SDK is a set of TypeScript packages built on [aztec.js](https://docs.aztec.network) and [viem](https://viem.sh). It covers deposits, transfers, withdrawals and refunds after a freeze.

| Package | Contents |
| --- | --- |
| `@oxide/oxide-client` | The flows: `deposit`, `submit` for transfers and withdrawal initiations, `withdraw` for finalization, the three refunds, and `FleetSigner` |
| `@oxide/oxide-lib` | Protocol types and hashes (`computeRecipientCommitment`, content hashes), the sealed enclave channel and attestation checks |
| `@oxide/l1-contracts` | viem wrappers for `OxidePortal`, `TeeRegistry` and `PortalFactory` |
| `@oxide/noir-contracts.js` | Generated aztec.js bindings, including `OxideTokenContract` |
| `@oxide/refund-proof` | Builds the Noir refund proofs. `oxide-client` calls it. |

## Install

The packages are not on npm. Use them from the Oxide monorepo:

```bash
git clone https://github.com/aztec-labs-eng/oxide
cd oxide
./bootstrap.sh            # builds the circuits, the contracts and every TypeScript package
```

Then depend on them from a package in `yarn-project/`:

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

The SDK pins the Aztec packages at `6.3.0-nightly.20261223` under the `@aztec-labs` scope. The Oxide contracts are compiled with the `6.0.0` toolchain. To build them, install it with `aztec-up install 6.0.0`.

Each package exports subpaths from its `dest/` folder:

```ts
import * as l1 from '@oxide/oxide-client/l1_operations.js';
import * as l2 from '@oxide/oxide-client/l2_operations.js';
import { FleetSigner } from '@oxide/oxide-client/fleet_signer.js';
import { OxidePortalContract } from '@oxide/l1-contracts';
import { OxideTokenContract } from '@oxide/noir-contracts.js/OxideToken';
```

Some `@oxide/oxide-client` modules do not import the generated bindings, so a wallet can use them without the Noir build. `fleet_signer.js` and `sign_migration.js` are two of them.

## What you need

- An aztec.js `Wallet`.
- A chain data source: an Aztec node client, or a [snapshot](/portal/freeze#reading-the-frozen-chain) client after a freeze.
- An L1 client, for deposits and for withdrawals that you finalize yourself.
- The deployment: the portal, the L2 token, its immutables and the enclave URL. The bridges manifest publishes them.
- The key material of each account that spends: secret key, salt and signing key. The enclave authorizes spends from the nullifier hiding key, so the SDK needs them to build spend metadata.

Before a wallet uses the token, register it with its immutables. `registerOxideToken(wallet, immutables, address)` from `@oxide/oxide-client/token.js` checks that the immutables give the address and stores them.

## Walkthrough

1. [Connect to an enclave](./signer)
2. [Deposit](./deposit)
3. [Transfer](./transfer)
4. [Withdraw](./withdraw)
5. [Refunds after a freeze](./refunds)

The end-to-end tests in [`yarn-project/end-to-end/src/e2e_oxide_portal`](https://github.com/aztec-labs-eng/oxide/tree/main/yarn-project/end-to-end/src/e2e_oxide_portal) run these flows against a local network.
