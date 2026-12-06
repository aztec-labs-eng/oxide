# Deploy step by step

This walks through a deployment by hand with Foundry and the repo scripts. Aztec Labs runs the same steps through `deploy/deploy` (see [below](#aztec-labs-pipeline)).

## Prerequisites

- A bootstrapped checkout of the [oxide repo](https://github.com/aztec-labs-eng/oxide) (`./bootstrap.sh`) and Foundry.
- An L1 deployer key with ETH. The commands below assume the deployer is also the portal owner.
- An Aztec account with fee juice on the target rollup.
- The Aztec **registry** address and **rollup version** you're targeting. Both come from the Aztec node's `getNodeInfo()`.
- A Chainlink **ETH/USD** price feed on the L1 chain, for the subsidy managers.

## 1. Shared contracts

Skip this if your environment already has a `CertManager` and `NitroValidator`.

```bash
cd l1-contracts
OXIDE_DEPLOY_TOKEN=false forge script script/DeployOxide.s.sol:DeployOxide \
  --sig 'deployVersionIndependentContracts()' \
  --rpc-url $L1_RPC_URL --private-key $DEPLOYER_KEY --broadcast
```

Leave `OXIDE_DEPLOY_TOKEN` unset on a test network to also deploy a mintable `TestERC20`.

## 2. L1 portal

```bash
export L1_RPC_URL=https://...
export OXIDE_OWNER=0x...            # owner: the deployer's address
export OXIDE_TOKEN=0x...            # underlying ERC-20
export OXIDE_CERT_MANAGER=0x...
export OXIDE_NITRO_VALIDATOR=0x...
export OXIDE_REGISTRY=0x...         # Aztec registry
export OXIDE_ROLLUP_VERSION=...
export OXIDE_PRICE_FEED=0x...       # Chainlink ETH/USD
export OXIDE_GLOBAL_LIMIT=...       # deposit bucket size, base units (default 1e27)
export OXIDE_RATE=...               # refill per second, base units (default 0)

forge script script/DeployOxide.s.sol:DeployOxide \
  --rpc-url $L1_RPC_URL --private-key $DEPLOYER_KEY --broadcast
```

Set `OXIDE_OWNER`, `OXIDE_TOKEN`, `OXIDE_CERT_MANAGER` and `OXIDE_NITRO_VALIDATOR` explicitly: the script falls back to placeholder addresses for them, which only suit tests. `OXIDE_REGISTRY`, `OXIDE_ROLLUP_VERSION` and `OXIDE_PRICE_FEED` have no fallback.

This deploys the Pool, the three refund verifiers, `OxidePortal` and the deposit `SubsidyManager`, registers the portal with the Pool, and writes every address to `out/oxide-deploy-manifest.json`. The deposit subsidy defaults to a 0.1 USD minimum profit and a 0.5 USD cap per sweep (`OXIDE_DEPOSIT_MIN_PROFIT`, `OXIDE_DEPOSIT_MAX`, 18-decimal USD).

Then the withdrawal subsidy manager:

```bash
OXIDE_PORTAL=0x... forge script script/DeployWithdrawalSubsidyManager.s.sol:DeployWithdrawalSubsidyManager \
  --rpc-url $L1_RPC_URL --private-key $DEPLOYER_KEY --broadcast
```

Its economics come from `OXIDE_PROCESSOR_FIXED_PROFIT`, `OXIDE_PROCESSOR_MAX_SUBSIDY`, `OXIDE_PROVER_FIXED_PROFIT`, `OXIDE_PROVER_MAX_SUBSIDY` (token base units, default 0) and the measured gas model in `l1-contracts/config/oxide_subsidy_gas_model.json`. Fund both subsidy managers with the underlying token.

## 3. L2 token

Deploy `OxideToken` with the portal address and the underlying's metadata, then bind the portal to it:

```ts
const { contract: l2Token } = await OxideTokenContract.deploy(wallet, portalEthAddress, name, symbol, decimals)
  .send({ from: deployer, fee });

await portal.initialize(l2Token.address.toField(), { waitForReceipt: true });
```

Read `name`, `symbol` and `decimals` from the L1 token so the two match. The constructor sets the contract's upgrade delay to ten years. A compromised private kernel could otherwise forge an upgrade.

`initialize` is one-shot. Check that the node's rollup version matches `OXIDE_ROLLUP_VERSION` first: the L2 token and the portal both bind it.

## 4. Enclaves

1. [Build the enclave image](/enclave/build) with this portal's address, the L2 token address, the L1 chain ID and the rollup version.
2. [Run it](/enclave/run).
3. Approve its measurement as the owner:

   ```bash
   cast send $PORTAL 'approveTeePcr0(bytes32)' "$(cast keccak 0x$PCR0)" --rpc-url $L1_RPC_URL --private-key $DEPLOYER_KEY
   ```

4. [Register it](/enclave/register) on L1 and consume the registration on L2.

Approve every PCR0 you might need before the next step. Run at least two enclaves with independent operators if you can.

## 5. Renounce ownership

```bash
cast send $PORTAL 'renounceOwnership()' --rpc-url $L1_RPC_URL --private-key $DEPLOYER_KEY
```

This locks the set of accepted enclave images and gives up the emergency freeze. After it, the portal can only be frozen once Aztec's registry moves to a new canonical rollup. Re-registering enclaves built from an already-approved PCR0 keeps working.

## 6. Smoke test and publish

Deposit, transfer and withdraw a small amount end to end. The [`@oxide/scripts`](https://github.com/aztec-labs-eng/oxide/tree/main/yarn-project/scripts) ops cover this. Then publish the portal, L2 token, rollup version, enclave URL and SIPA broadcaster in your env registry so wallets and [relayers](/relayer/run) can find them.

## Aztec Labs pipeline

Aztec Labs runs the same sequence from a version branch:

```bash
deploy/deploy seed --version v4 --aztec-node-url https://<node>/ ...   # one-time per version
deploy/deploy --version v4
```

| Step | Does |
| --- | --- |
| `build` | Build contracts, circuits and TypeScript |
| `01-l1` | `DeployOxide` and `DeployWithdrawalSubsidyManager` |
| `02-l2` | Deploy `OxideToken`, `initialize` the portal |
| `03-enclave` | Build images, launch the Nitro host, stage the EIF |
| `04-register` | Approve PCR0, register, consume on L2, renounce |
| `05-registry` | Publish to the env registry |
| `06-relayer` | Per-version relayer host (test networks) |
| `07-resolver-cutover` | Point name resolution at this version (test networks) |
| `08-fund-subsidies` | Fund subsidy managers (test networks) |
| `09-smoke` | Deposit, claim and balance round trip |

On mainnet the pipeline binds to the existing token, pays L2 fees with bridged fee juice and skips the test-network steps. Shared contracts are deployed once per environment with `infra/scripts/shared-l1.sh`.
