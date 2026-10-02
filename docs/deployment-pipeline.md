# Oxide local deployment

For a fresh Sepolia core-to-TEE run, use the
[dev fleet rerun runbook](dev-fleet-rerun.md). It records the same script entry
points used by the workflows and has a run record for actual results.

The editable [Etherplan project](../etherplan/core/main.ethp), [variable declarations](../etherplan/core/variables.ethp), and [local values](../etherplan/core/main.local.ethpvars) are the L1 deployment definition. Etherplan loads `main.ethp` and the other root-level `.ethp` files as one project. It contains the eleven original L1 contracts plus `ProverSubsidy`, and optionally `WithdrawalSubsidy`. The Aztec registry and L1 underlying token are external inputs; enabling withdrawal also requires a pinned ETH/USD price feed. `SIPAFactory` remains in the stealth-deposit release, and `DepositSubsidy` remains outside these specs.

`OxidePortal.initialize(bytes32)` is an operator transaction after L2 deployment. It is deliberately absent from the Etherplan spec. Etherplan plans, deploys, and verifies L1 contract resources; the operator verifies the L2 token and records the separate initialization transaction.

## Prepare

Use Node 24, Aztec 5.2.0, and Foundry 1.7.1, the release the workflows pin. Start the local network with `aztec start --local-network`, then build and install:

```sh
corepack yarn install --immutable
corepack yarn deploy:build
corepack yarn deploy setup_l1_dependencies
corepack yarn deploy build_refund_verifiers
corepack yarn deploy build_l1_contracts
corepack yarn deploy build_l2_contracts
corepack yarn etherplan --version
```

Review the spec and its `.ethpvars` file for chain ID, `mixer`, owner, registry, underlying token, external code hashes, rollup addresses/version, caps, funding inputs, library links, and Portal getter checks. Etherplan derives every core L1 CREATE2 salt from the mixer, which for a deployed bridge is `oxide/<environment>/<bridge ID>` (the local overlay keeps its original `brg-local-test-001` string so the rehearsal's addresses stay put); no per-contract L1 salts are supplied. Use `aztec get-node-info --json` and `cast codehash <address> --rpc-url http://localhost:8545` to confirm network inputs. Signer keys belong in the process environment, never in these files. The L1 build checks the Solidity mirror constants against Noir and generated TypeScript. The Noir SHA-256 Brillig constraint warning still needs resolution before mainnet use.

Set `subsidyOwner` to the persistent operator of the subsidy contracts. The
Portal's temporary owner can later be renounced without removing the subsidy
owner's ability to set rates and defund. `ProverSubsidy` is deployed with the
Portal and starts with a zero payout rate. To deploy `WithdrawalSubsidy` in
the same core plan, supply
`withdrawalPriceFeedAddress` and
`withdrawalPriceFeedCodeHash`. Check the feed's denomination, decimals,
freshness and deployment on the target chain before planning. The pricing code
converts ETH/USD into underlying token units, so its economics require a
USD-denominated underlying. Withdrawal is enabled by default for new target
workspaces; set `withdrawalSubsidyEnabled = false` to omit it. The checked-in
local overlay disables it because no reviewed local feed exists. Both subsidy
contracts begin unfunded; rate configuration and funding need separate owner
transactions and verification before relayer modes rely on their quotes.

The core receipt records `proverSubsidy`, `withdrawalSubsidy` (null when
disabled), `plainWithdrawalExecutor`, and `fpcFunder`; the relayer reads them
from that receipt. The L1 `OperationExecutor` used by the relayer remains a
separate release. The
withdrawal subsidy authorizes the core `PlainWithdrawalExecutor`, not that
reusable operations contract.

The local `.ethpvars` file sets `fpcBeneficiary` to a nonzero dummy address and `fpcFundingCut` to one underlying-token base unit. These values exercise Funder-before-Portal deployment and do not identify a real ClaimFPC. Replace the beneficiary with a verified L2 counterfactual before any release that funds an FPC. `FPCFunderTestnet` also fixes a Sepolia Uniswap router and pool route in its code; a plain local chain cannot exercise its swap until that route is supplied or adapted.

## Coordinated core deployment

The [shell coordinator](core-deployment-shell-coordinator.md) runs the core
builds, Etherplan plan/apply/verify, L2 token deployment and live verification,
and the one-time Portal initialization in order. It uses the same core spec and
workspace as the manual steps below:

```sh
export L1_RPC_URL=http://localhost:8545
export AZTEC_NODE_URL=http://localhost:8080
export AZTEC_LOCAL=true
export ETHERPLAN_DEPLOYERS=0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266
export ETHERPLAN_OWNER=0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266
export ETHERPLAN_MAX_SPEND_WEI=10000000000000000000
export L2_TOKEN_NAME='Oxide Local'
export L2_TOKEN_SYMBOL=OXIDE
export L2_TOKEN_DECIMALS=18
export L2_DEPLOYMENT_SALT=0x0000000000000000000000000000000000000000000000000000000000001234
# Load DEPLOYER_PRIVATE_KEY, AZTEC_DEPLOYER_SECRET and OWNER_KEYSTORE securely.
corepack yarn deploy deploy_bridge local
```

The command emits a final JSON line with the Portal, token, and prover subsidy
addresses, the withdrawal subsidy and feed addresses or `null`, the L2
deployment result, and the Portal initialization action and transaction hash.
Remove `AZTEC_LOCAL` outside the local network; the coordinator still checks
the token at the checkpointed Aztec tip before initializing L1. Proving is a
separate gate before the later owner-renounce step.
For a manual GitHub Actions run, use the
[dispatch workflow](../.github/workflows/core-contract-deploy.yml) and its
[input and secret reference](core-deployment-shell-coordinator.md#manual-github-actions-dispatch).

## Deploy L1

Validate and review the plan, especially the predicted `contract:fpcFunder`,
`contract:oxidePortal`, and `contract:proverSubsidy` addresses. The local overlay
has twelve `deploy` actions; enabling withdrawal adds a thirteenth and a price
feed external. Then apply it:

```sh
(cd etherplan/core && node ../../node_modules/etherplan/dist/cli.js validate --workspace local)
export ETH_RPC_URL=http://localhost:8545
export ETHERPLAN_DEPLOYERS=0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266
export ETHERPLAN_OWNER=0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266
export ETHERPLAN_MAX_SPEND_WEI=10000000000000000000
corepack yarn deploy run_etherplan plan etherplan/core local
corepack yarn deploy run_etherplan apply etherplan/core local
```

Set `DEPLOYER_PRIVATE_KEY` for `apply`. The example Portal owner, subsidy owner,
and deployer are the first funded local L1 account. If the predicted Portal
address differs from the intended address, review the changed artifact,
constructor inputs, external contracts, or `mixer` before deploying L2. A repeat
local plan should show only `reuse` actions for twelve contracts and two
externals. A withdrawal-enabled plan includes thirteen contracts and three
externals.

## Reusable Etherplan command

The L1 Etherplan sequence can be run from any release directory that
contains `main.ethp`:

```sh
export ETH_RPC_URL=http://localhost:8545
export ETHERPLAN_DEPLOYERS=0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266
export ETHERPLAN_OWNER=0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266
export ETHERPLAN_MAX_SPEND_WEI=10000000000000000000
# Load DEPLOYER_PRIVATE_KEY from the operator's secret manager.
corepack yarn deploy run_etherplan all etherplan/core local
```

Use `plan` and `apply` separately to inspect the saved
`etherplan/core/.etherplan/local/plan.json` before applying. Apply verifies
every resource before recording success. Run `verify` later when you need a
fresh drift check. The script works with other Etherplan release directories
using the same environment variables.

## Deploy and inspect L2

The [L2 deployment command](../tools/deploy/src/deploy_l2_token.ts) uses `aztec.js` directly. It computes the universal token address from the compiled artifact, Portal, token metadata, and salt, then checks that address on the target Aztec network. An existing published and initialized token is reported as `reused` without a transaction. A new deployment needs the deployer's privacy master secret to create an initializerless Schnorr account. The example Portal address below came from a completed local trial; replace it if the current plan predicts a different Portal:

```sh
export AZTEC_NODE_URL=http://localhost:8080
export AZTEC_LOCAL=true
# Load AZTEC_DEPLOYER_SECRET from the operator's secret manager for a new deployment.
export L1_PORTAL_ADDRESS=0x9a5746647aaacee405bd8badfa0f7f3f05c20b30
export L2_TOKEN_NAME='Oxide Local'
export L2_TOKEN_SYMBOL=OXIDE
export L2_TOKEN_DECIMALS=18
export L2_DEPLOYMENT_SALT=0x0000000000000000000000000000000000000000000000000000000000001234

corepack yarn deploy:build
corepack yarn deploy deploy_l2_token
```

Keep the secret out of the repository and shared shell history. A repeat run after the token is published does not need the secret. Local mode uses the network's SponsoredFPC and skips real proofs. On another network, omit `AZTEC_LOCAL` and fund the derived L2 account with Fee Juice before deployment. Both modes wait for `checkpointed`. The command ends with a JSON line containing `action`, `address`, `portal`, `verifiedAt`, and, for a new deployment, `txHash` and `txStatus`. It checks the live contract instance and Portal storage at that status. A pending deployment is not yet visible as published, so check its transaction status before retrying. Before initializing L1 manually, confirm on the **current** Aztec network:

1. `aztec get-node-info --json` identifies the intended rollup and L1 chain.
2. The deployment transaction receipt reports a successful, checkpointed deployment. A `reused` result has no new transaction hash; the command checks the token at the required chain tip.
3. `aztec_getContract` returns the deployed token at its address. For example: `curl -sS http://localhost:8080 -H 'content-type: application/json' --data '{"jsonrpc":"2.0","id":1,"method":"aztec_getContract","params":["0xTOKEN_ADDRESS"]}'`.
4. The deployment command's `portal` value equals the reviewed L1 Portal address. Record the token address, deployment transaction, and Portal address together.

Etherplan cannot determine whether that L2 token exists or points to the intended Portal. The operator checks this before signing the one-time L1 call.

## Initialize the Portal

Using the actual L1 Portal address and the verified 32-byte Aztec token address, have the Portal owner run the [initialization script](../tools/deploy/bash/bridge/initialize_portal.sh) through the deploy CLI. It makes one `cast send` call:

```sh
export L1_RPC_URL=http://localhost:8545
export L1_PORTAL_ADDRESS=0x9a5746647aaacee405bd8badfa0f7f3f05c20b30
export L2_TOKEN_ADDRESS=0x0d7c8a1c88dc0cd3eb94b919a8d3eeaa301865de04c94827ea7da95fb01a985a
export OWNER_KEYSTORE=/path/to/owner-keystore

cast call "$L1_PORTAL_ADDRESS" '$initialized()(bool)' --rpc-url "$L1_RPC_URL"
corepack yarn deploy initialize_portal
cast call "$L1_PORTAL_ADDRESS" '$l2Portal()(bytes32)' --rpc-url "$L1_RPC_URL"
cast call "$L1_PORTAL_ADDRESS" '$initialized()(bool)' --rpc-url "$L1_RPC_URL"
```

Check that `$initialized()` is `false` before sending, then `true` afterward, and that `$l2Portal()` equals the reviewed token address. Save the L1 transaction receipt alongside the L2 deployment receipt. The `initialize` call is owner-only and can run only once; a replacement L2 token requires a new Portal. Etherplan does not manage or reverify this operator transaction.
The initialization script prints the `cast send` receipt as JSON.

Etherplan writes state and its signed-transaction journal under `etherplan/core/.etherplan/local/`; Git ignores them. A restarted in-memory local network is a new chain, so start with fresh local state for each trial. A future mainnet release needs its own reviewed spec and plan. Regenerate saved plans after changing the spec, variables, or Etherplan version.

The [0.0.5-beta live stress report](etherplan-005-live-stress.md) covers the
split projects, all five local release applies, workspace isolation, repeat
plans, and expected failures. The [0.0.4-beta report](etherplan-004-live-stress.md)
contains the broader contract mutation matrix. The
[earlier change scenarios](etherplan-change-scenarios.md) record historical
0.0.2-beta and 0.0.3-beta exercises.

The [stealth-deposit deployment](stealth-deposit-deployment.md) is a separate
Etherplan release after the Portal and Token are initialized. It deploys the
SIPA factory and deposit implementation, then blesses the implementation for
that Portal.

The [name-registration deployment](name-registration-deployment.md) follows
the stealth release. It reuses that SIPA factory, deploys the name and account
contracts, sets the registry pointers, and blesses the registration intent.

The [resolver contract deployment](resolver-deployment.md) follows name
registration. It deploys the linked pinned proof verifier and Resolver, then
rehearses an operator record and proof-backed CCIP lookup before the later
gateway and watcher cutover sets the registry's resolver pointer.

The [L1 operations deployment](l1-operations-deployment.md) builds and deploys
the separate OperationExecutor and L2 Broadcaster used by the watcher and
relayer. Both addresses must be verified before the funded-deposit path starts.
