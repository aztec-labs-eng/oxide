# Local bridges

`run_local_bridges` deploys the bridges on a local Aztec network, for example for the wallet sandbox. It applies the same Etherplan root as a deployment: the bridge factory, the Portal of each bridge, and the FirstProverProofSubmitter of each bridge. It also publishes and locks the L2 token of each bridge. It uses no AWS account, no catalog and no TEE fleet.

## What it deploys

- A mock CertManager and a mock NitroValidator. The TeeRegistry uses them in place of the attestation contracts. A test can then register an enclave with a test attestation (`MockNitroValidator.setRegistrationPtrs`).
- One MintableToken with 18 decimals for each bridge key. It is the underlying token of the bridge. Each account can mint it.
- The Etherplan root `etherplan/deployment` in the workspace `local`, with the bridge factory `bfc-local` and the bridges `brg-<key>-local`.
- The OxideToken of each bridge on the L2. The SponsoredFPC of the local network pays its fees.

The first account of the Anvil test mnemonic deploys each contract and is the Portal owner. Each bridge has the caps of the v6-prod bridges. The bridge factory has no DepositAuth, so no Portal names one, and the Portals take no authorized deposit.

## Run

You need the Aztec toolchain of `aztec-toolchain.sh` and the L1 dependencies (`corepack yarn deploy setup_l1_dependencies`).

1. Start a local Aztec network: `aztec start --local-network`.
2. From the repository root, deploy one bridge for each key:

   ```sh
   corepack yarn deploy:build
   corepack yarn deploy run_local_bridges dist/local-bridges usdc dai
   ```

The command builds the refund verifiers, the L1 contracts, the mocks and the L2 token before it deploys. With `--prebuilt` before the output directory, it builds nothing: it reads the L1 contracts, the refund verifiers and the mocks from `dist/l1_contracts/artifacts`, and the L2 token from `L2_TOKEN_ARTIFACT`, else from `dist/l2_token/artifacts/OxideToken.json`. Use it when another build or a pin extraction already wrote these files, for example in a checkout that must not compile Noir. The command stops and names each file that is missing. The output directory must be in the repository, and Git must ignore it. The command writes `local-bridges.json` to it, with the address of each contract and each token.

| Variable | Default | Use |
| --- | --- | --- |
| `ETH_RPC_URL` | `http://127.0.0.1:8545` | The L1 of the local network. |
| `AZTEC_NODE_URL` | `http://127.0.0.1:8080` | The Aztec node of the local network. |
| `LOCAL_PCR0` | SHA-384 of `oxide-test-pcr0` | The PCR0 that the TeeRegistry accepts, as 96 hex characters. The end-to-end tests use the default. |
| `AZTEC_DEPLOYER_SECRET` | A random value | The secret of the L2 account that publishes the tokens. |
| `L2_TOKEN_ARTIFACT` | `dist/l2_token/artifacts/OxideToken.json` | The compiled OxideToken that the run publishes. |

Each run deploys a new set of contracts, also on the same chain, because the mocks and the underlying tokens get new addresses. Before it applies the root, the run deletes the Etherplan state of the workspace `local`.

## Related

- [Deployment model](deployment-model.md): the units and what one run does.
