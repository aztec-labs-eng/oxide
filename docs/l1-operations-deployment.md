# Local L1 operations deployment

This release deploys the L1 `OperationExecutor` and the L2 `Broadcaster`. The executor has no constructor arguments or owner. Its `execute` function is permissionless and pays the caller the increase in the selected payout token. The Broadcaster has no constructor arguments. Use one reviewed address for each contract across the resolver watcher, clients, and the relayer.

## Build and verify the L1 executor

Use Node 24, Aztec 5.2.0, and the same Foundry dependencies as the core deployment:

```sh
corepack yarn install --immutable
corepack yarn deploy:build
corepack yarn deploy setup_l1_dependencies
corepack yarn deploy build_l1_operation_executor_contract
(cd etherplan/l1-operations && node ../../node_modules/etherplan/dist/cli.js validate --workspace local)
```

The dedicated build writes `dist/l1_operation_executor/artifacts/`. The [Etherplan spec](../etherplan/l1-operations/main.ethp) has its own state and transaction journal. Its chain ID and `operations_id` mixer are local examples. Review both against the target network before planning. With a running local network, save and review the plan, apply it with the deployer key in the environment, and verify:

```sh
export ETH_RPC_URL=http://localhost:8545
export ETHERPLAN_DEPLOYERS=0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266
export ETHERPLAN_OWNER=0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266
export ETHERPLAN_MAX_SPEND_WEI=10000000000000000000
corepack yarn deploy run_etherplan plan etherplan/l1-operations local
corepack yarn deploy run_etherplan apply etherplan/l1-operations local
corepack yarn deploy run_etherplan verify etherplan/l1-operations local
```

Record the deployed address, code hash, and transaction receipt. A repeat plan should reuse the executor. Make a separate reviewed vars file for a persistent network; the local chain ID and `operations_id` are examples.

For a persistent environment, give the operations pair its own `operations_id`.
A pair belongs to its environment's chain, not to a bridge: neither contract
knows about one, so every bridge, name stack, relayer, and resolver on that
chain can use the same pair, and its ID is not derived from a `bridge_id`.
Relayers that share a pair see each other's broadcasts and can execute them.
For example, after filling in
`etherplan/backends/dev.json` and preparing reviewed `.ethpvars`:

```sh
corepack yarn deploy run_l1_operations plan dev ops-001 --var-file path/to/operations.ethpvars
corepack yarn deploy run_l1_operations apply dev ops-001 --var-file path/to/operations.ethpvars
corepack yarn deploy run_l1_operations verify dev ops-001 --var-file path/to/operations.ethpvars
```

The helper selects the dev backend settings and scopes the executor's remote
state and journal to `dev__ops-001`. Use the same `operations_id` in the
reviewed record for the separately deployed Broadcaster. For a persistent
environment, `ensure-operations.yml` runs these L1 steps together with
the L2 Broadcaster deployment and publishes a verified operations receipt
under `deployments/operations/<operations_id>/`. Dispatch it with the
environment, `operations_id`, and reviewed Broadcaster salt. It takes the
chain from the environment's `chain` in `infra/root/env.json` and checks the
L1 RPC and Aztec node against it. The receipt pins that chain (chain ID,
genesis hash, rollup and rollup version), executor creation proof
and live code hash, Broadcaster artifact, salt, class ID, address, and
checkpointed readback. Pass its `{path, sha256}` reference to the name stack
and relayer workflows.

## Build and verify the L2 Broadcaster

The Broadcaster deployment uses the compiled artifact to derive a universal address from a reviewed salt. The command checks for an existing published contract before it asks for the deployer secret. It uses the local SponsoredFPC only when `AZTEC_LOCAL=true`.

```sh
corepack yarn deploy build_l2_broadcaster
export AZTEC_NODE_URL=http://localhost:8080
export AZTEC_LOCAL=true
export L2_BROADCASTER_SALT=0x0000000000000000000000000000000000000000000000000000000000005678
# For a new deployment, load AZTEC_DEPLOYER_SECRET from the operator's secret manager.
corepack yarn deploy deploy_l2_broadcaster
```

Outside local mode, omit `AZTEC_LOCAL` and fund the derived deployer account with Fee Juice first. The command reports `reused` or `deployed` as JSON and waits for a checkpointed deployment. Confirm the transaction becomes proven, `aztec_getContract` returns the Broadcaster at the reported address, and the address and artifact match the intended Aztec rollup. Record the salt, artifact hash, address, transaction receipt, and rollup identity together. A pending deployment is not yet visible as published; check its transaction status before retrying.

For catalog deployments, the name stack derives the executor and
Broadcaster addresses from the verified operations receipt. The relayer
reads the same receipt at startup. `publish_operations` waits up to ten minutes
for a newly deployed Broadcaster to reach the checkpointed tip before it publishes. Start the relayer's discovery loop
before any client broadcasts an operation, because the operation payload in
the L2 transaction is short lived.
