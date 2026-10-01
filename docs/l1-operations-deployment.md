# Channel deployment: the L1 executor and L2 Broadcaster

This release deploys the L1 `OperationExecutor` and the L2 `Broadcaster`, which together are a **channel**. The executor has no constructor arguments or owner. Its `execute` function is permissionless and pays the caller the increase in the selected payout token. The Broadcaster has no constructor arguments. Use one reviewed address for each contract across the resolver watcher, clients, and the relayer.

A channel is a unit with the common record shape ([unit workflow contracts](deployment-workflow-contracts.md#one-record-shape)): its ID is `chn-<digits>`, its revisions live under `deployments/channel/<channel ID>/` behind a `current.json`, and its anchor is the executor's address and code hash and the Broadcaster's address and class ID. A rerun that reuses both contracts publishes nothing; a different contract under the same ID is refused. The relayer and the name stack depend on a channel by identity, and the relayer's anchor includes it, so moving a relayer to another channel needs a new relayer ID.

## Build and verify the L1 executor

Use Node 24, Aztec 5.2.0, and the same Foundry dependencies as the core deployment:

```sh
corepack yarn install --immutable
corepack yarn deploy:build
corepack yarn deploy setup_l1_dependencies
corepack yarn deploy build_l1_operation_executor_contract
(cd etherplan/l1-operations && node ../../node_modules/etherplan/dist/cli.js validate --workspace local)
```

The dedicated build writes `dist/l1_operation_executor/artifacts/`. The [Etherplan spec](../etherplan/l1-operations/main.ethp) has its own state and transaction journal. Its chain ID and `mixer` are local examples. Review both against the target network before planning. With a running local network, save and review the plan, apply it with the deployer key in the environment, and verify:

```sh
export ETH_RPC_URL=http://localhost:8545
export ETHERPLAN_DEPLOYERS=0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266
export ETHERPLAN_OWNER=0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266
export ETHERPLAN_MAX_SPEND_WEI=10000000000000000000
corepack yarn deploy run_etherplan plan etherplan/l1-operations local
corepack yarn deploy run_etherplan apply etherplan/l1-operations local
corepack yarn deploy run_etherplan verify etherplan/l1-operations local
```

Record the deployed address, code hash, and transaction receipt. A repeat plan should reuse the executor. Make a separate reviewed vars file for a persistent network; the local chain ID and mixer are examples.

For a persistent environment, give the channel its own ID (`chn-<digits>`);
the helper passes its mixer, `oxide/<environment>/<channel ID>`, to
Etherplan. A channel belongs to its environment's chain, not to a bridge:
neither contract knows about one, so every bridge, name stack, relayer, and
resolver on that chain can use the same channel, and its ID is not derived
from a bridge ID. Relayers that share a channel see each other's broadcasts
and can execute them.
For example, after filling in
`etherplan/backends/dev.json` and preparing reviewed `.ethpvars`:

```sh
corepack yarn deploy run_l1_operations plan dev chn-001 --var-file path/to/operations.ethpvars
corepack yarn deploy run_l1_operations apply dev chn-001 --var-file path/to/operations.ethpvars
corepack yarn deploy run_l1_operations verify dev chn-001 --var-file path/to/operations.ethpvars
```

The helper selects the dev backend settings and scopes the executor's remote
state and journal to `dev__chn-001`. Use the same channel ID for the
separately deployed Broadcaster. For a persistent environment,
`ensure-channel.yml` runs these L1 steps together with the L2 Broadcaster
deployment and publishes a verified channel receipt under
`deployments/channel/<channel ID>/`, moving its `current.json`. Dispatch it
with the environment and `channel_id`. Nothing else is reviewed: the Broadcaster salt
is derived from the two (see below). It takes the
chain from the environment's `chain` in `infra/root/env.json` and checks the
L1 RPC and Aztec node against it. The receipt pins that chain (chain ID,
genesis hash, rollup and rollup version), executor creation proof
and live code hash, Broadcaster artifact, salt, class ID, address, and
checkpointed readback. Pass its `{path, sha256}` reference to the name stack
and relayer workflows.

## Build and verify the L2 Broadcaster

The Broadcaster is a universal deployment with no constructor arguments, so its address follows from the compiled artifact and its salt. The salt is not an input: `deploy_l2_broadcaster` derives it from the target environment and the channel ID, as the L2 token and ClaimFPC salts are derived from the bridge ID (`oxide:broadcaster:salt:v2:<environment>/<channel_id>`, hashed and reduced into the field). One channel ID therefore names one Broadcaster address per environment, and `publish_channel` refuses a Broadcaster at any other address. The command checks for an existing published contract before it asks for the deployer secret. It uses the local SponsoredFPC only when `AZTEC_LOCAL=true`.

```sh
corepack yarn deploy build_l2_broadcaster
export TARGET_ENVIRONMENT=dev
export AZTEC_NODE_URL=http://localhost:8080
export AZTEC_LOCAL=true
# For a new deployment, load AZTEC_DEPLOYER_SECRET from the operator's secret manager.
corepack yarn deploy deploy_l2_broadcaster chn-001
```

Outside local mode, omit `AZTEC_LOCAL` and fund the derived deployer account with Fee Juice first. The command reports `reused` or `deployed` as JSON, with the derived salt, and waits for a checkpointed deployment. Confirm the transaction becomes proven, `aztec_getContract` returns the Broadcaster at the reported address, and the address and artifact match the intended Aztec rollup. Record the artifact hash, address, transaction receipt, and rollup identity together. A pending deployment is not yet visible as published; check its transaction status before retrying.

For catalog deployments, the name stack derives the executor and
Broadcaster addresses from the verified channel receipt. The relayer
reads the same receipt at startup. `publish_channel` waits up to ten minutes
for a newly deployed Broadcaster to reach the checkpointed tip before it publishes. Start the relayer's discovery loop
before any client broadcasts an operation, because the operation payload in
the L2 transaction is short lived.
