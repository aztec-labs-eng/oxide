# Core deployment shell coordinator

The [deploy_bridge.sh](../tools/deploy/bash/bridge/deploy_bridge.sh) command
builds the core contracts, deploys the L1 core and L2 OxideToken, and binds
OxidePortal to that token. Run it from the repository root through the deploy
CLI:

    corepack yarn deploy deploy_bridge local
    TARGET_ENVIRONMENT=staging BRIDGE_ID=brg-v1 \
      corepack yarn deploy deploy_bridge staging__brg-v1 --var-file path/to/core.ethpvars

## Inputs

- An Etherplan workspace and core variables containing the Registry, underlying
  token, Portal owner, persistent subsidy owner, economics, and `mixer`, the
  bridge's `oxide/<environment>/<bridge ID>`. Etherplan derives every L1
  CREATE2 salt from the mixer. To deploy
  `WithdrawalSubsidy`, also include its enable flag and the
  verified ETH/USD feed address and code hash. The standard workspace vars file
  loads automatically; optional --var and --var-file arguments pass through.
- L1 RPC, Aztec node URL, and the intended Aztec rollup identity.
- L2 token name, symbol, decimals, and deployment salt.
- L1 deployer, L2 deployer, and Portal owner signer inputs. Secrets stay in the
  operator environment or secret store, not the variable file or output.

Set L1_RPC_URL, AZTEC_NODE_URL, ETHERPLAN_DEPLOYERS, ETHERPLAN_OWNER,
ETHERPLAN_MAX_SPEND_WEI, L2_TOKEN_NAME, L2_TOKEN_SYMBOL, L2_TOKEN_DECIMALS, and
L2_DEPLOYMENT_SALT. Set DEPLOYER_PRIVATE_KEY for a new L1 deployment,
AZTEC_DEPLOYER_SECRET for a new L2 deployment, and OWNER_KEYSTORE if the Portal
still needs initialization. Install root Yarn dependencies first with `corepack yarn install --immutable`. The
command builds the deploy CLI and installs L1 build dependencies when missing.
The keystore is passed to `cast send` for the separate Portal initialization
transaction. The core Etherplan project has no owner calls, so its apply uses
`DEPLOYER_PRIVATE_KEY` and does not need `OWNER_PRIVATE_KEY`. Etherplan's
`OWNER_PRIVATE_KEY` setting accepts a raw hexadecimal key for releases with
owner calls; it does not read the JSON keystore.

## Responsibility boundary

The [core Etherplan spec](../etherplan/core/main.ethp) defines the L1 contracts,
including `ProverSubsidy` and optional `WithdrawalSubsidy`, and declares
external code hashes and constructor getter checks. Etherplan handles
validation, planning, predicted addresses, deployment, creation evidence,
recovery, and verification of this L1 state. The coordinator invokes
[run_etherplan.sh](../tools/deploy/bash/etherplan/run_etherplan.sh) and reads the verified
Portal and subsidy addresses through Etherplan output. It does not repeat L1
code, getter, or external-contract checks, and it does not add a separate
predicted-address review step.

Etherplan does not deploy Aztec contracts. The core spec also deliberately
omits the one-time Portal initialization. The coordinator owns the L2 existence
and Portal-binding check before invoking
[initialize_portal.sh](../tools/deploy/bash/bridge/initialize_portal.sh).

## Shell flow

The outline below omits parsing and input validation; the script performs them.

    corepack yarn deploy:build
    ensure_l1_build_dependencies
    export ETH_RPC_URL="$L1_RPC_URL"
    corepack yarn deploy build_refund_verifiers
    corepack yarn deploy build_l1_contracts
    corepack yarn deploy build_l2_contracts

    corepack yarn deploy run_etherplan plan etherplan/core "$ETHP_WORKSPACE" \
      --var-file "$CORE_VARS_FILE"
    # Once the bridge has a core revision, only periphery contracts may deploy.
    corepack yarn deploy check_core_plan "etherplan/core/.etherplan/$ETHP_WORKSPACE/plan.json" "$CORE_CURRENT_PORTAL"
    corepack yarn deploy run_etherplan apply etherplan/core "$ETHP_WORKSPACE" \
      --var-file "$CORE_VARS_FILE"
    core_output=$(cd etherplan/core && node ../../node_modules/etherplan/dist/cli.js output \
      --workspace "$ETHP_WORKSPACE")
    portal=$(parse_portal "$core_output")
    prover_subsidy=$(parse_prover_subsidy "$core_output")
    withdrawal_subsidy=$(parse_optional_withdrawal_subsidy "$core_output")

    require_aztec_node_matches_intended_rollup
    token_result=$(L1_PORTAL_ADDRESS="$portal" \
      corepack yarn deploy deploy_l2_token)
    token=$(parse_address_from_token_result "$token_result")

    # deploy_l2_token checks the actual Aztec node before returning:
    # the expected instance is published and initialized at token, and
    # the token's stored Portal address equals portal at the required status.

    if portal_initialized "$portal"; then
      require_portal_l2_address_equals "$portal" "$token"
    else
      L1_PORTAL_ADDRESS="$portal" L2_TOKEN_ADDRESS="$token" \
        corepack yarn deploy initialize_portal
      require_successful_l1_receipt
      require_portal_initialized_and_bound "$portal" "$token"
    fi

    output portal, token, subsidies, deployment transactions, and binding readbacks

The [deploy_l2_token.ts](../tools/deploy/src/deploy_l2_token.ts) helper derives
the universal address, deploys or reuses the token, checks its initialization
metadata, and reads the live contract instance and Portal storage from the
Aztec node. The shell script parses that structured result and compares the
node's L1 chain and Rollup identity with Etherplan's verified output.

On a retry, an already initialized Portal is accepted only when its stored
token address matches this token. The coordinator reads that binding before
L2 deployment and refuses to create a new token when the Portal is already
initialized. A different binding is an error. Etherplan does not manage or
reverify this initialization transaction, so the coordinator must read it back.

## L2 completion: upstream and current guide

At upstream commit bda991f849828bd56e4ccb42d5141b05a7d88c03,
[applyL2Tuple](https://github.com/aztec-labs-eng/oxide/blob/bda991f849828bd56e4ccb42d5141b05a7d88c03/yarn-project/scripts/src/deploy/desired/l2_tuple.ts)
awaits the token deployment, then reads getContract and the token's Portal
storage before initializing L1. Aztec 5.2.0 defaults the deployment wait to
CHECKPOINTED. Upstream has no explicit PROVEN wait.

This coordinator waits for CHECKPOINTED and reads the token instance and Portal
storage at the checkpointed tip on both local and remote networks. Remote
deployment still generates a real transaction proof. Reused tokens pass the
same tip-specific readback even when their original transaction hash is
unavailable. A separate PROVEN check is needed before the later owner-renounce
step; this coordinator does not perform that step.

The command prints a final JSON line with the Portal, token, prover subsidy,
optional withdrawal subsidy and feed, L2 deployment result, and L1
initialization action and transaction hash. `null` withdrawal fields mean the
core plan left that subsidy disabled.

## Revising core periphery

The executor and subsidies of a deployed bridge can be replaced in place; see
[Core revisions](deployment-composition.md#core-revisions). Commit the
contract change and rerun the core workflow with the same bridge ID:

1. When the executor changes, drain it first. Stop withdrawals toward the
   old executor and wait until the relayer has finalized every pending
   withdrawal. The redeployed relayer finalizes only the new executor and
   permanently drops a withdrawal burned toward the old one; its funds stay
   in the Outbox, but no relayer completes it.
2. `core-contract-deploy` reads the bridge's current revision and runs
   `check_core_plan` between plan and apply. The plan must reuse the Portal
   and every contract it was constructed with, and may deploy only the
   executor and subsidies. A plan that would redeploy a fixed contract stops
   before any transaction. The run reuses the token and initialization, then
   publishes a revision with the new addresses and moves the bridge's
   `current.json`.
3. The subsidy owner configures and funds a new subsidy, and defunds the
   retired one.
4. Run `relayer-deploy` with the new core reference and the same relayer ID,
   then `relayer-activate`. The relayer pins its core revision exactly, so
   the composer refuses it until this is done. The relayer now uses the new
   executor and subsidies.
5. Run `deployment-compose` with the new core and relayer references. The
   fleet, host release, channel and name stack depend on the bridge by
   identity, or not at all, and keep their receipts.

No step needs the Portal owner, so a renounced Portal is revised the same way.

## Manual GitHub Actions dispatch

The [core deployment workflow](../.github/workflows/core-contract-deploy.yml)
has only a `workflow_dispatch` trigger. Select **Deploy core contracts and L2
token**, enter the bridge ID (`brg-vN`, such as `brg-v1`), and choose
its GitHub deployment environment. The seed is the checked-in
`deployments/seeds/<environment>/<bridge ID>.json`, so `brg-v1` on `dev`
reads `deployments/seeds/dev/brg-v1.json` and deploys in Etherplan
workspace `dev__brg-v1` with mixer `oxide/dev/brg-v1`. The ID carries no
environment. The seed holds only the bridge's own parameters: the
underlying token and its code hash, the subsidy owner, rate, global limit, FPC
funding cut and withdrawal subsidy feed. The chain (chain ID, genesis hash,
Registry, rollup, Inbox and Outbox) comes from the environment's `chain` block
in [`deployments/environments/<environment>.json`](../deployments/environments/dev.json). The workflow reads the shared `etherplan/backends/dev.json`
settings; the distinct workspace isolates the bridge's remote state and
journal. The GitHub environment holds only `AWS_DEPLOYMENT_ROLE_ARN` (the role
every workflow assumes through OIDC) and `AWS_REGION`. The job loads these
inputs from SSM, with the bridge ID as the stack; see
[deployment inputs](../infra/root/README.md#deployment-inputs-in-ssm).

Settings:

| Name | Value |
| --- | --- |
| `L1_DEPLOYERS` | Comma-separated L1 deployer addresses |
| `L1_VERIFICATION_RPC_URL` | Fallback Sepolia RPC with historical state-override support for Etherplan creation replay |
| `AZTEC_NODE_URL` | Aztec node endpoint |
| `PORTAL_OWNER` | Temporary Portal owner, also used by the later PCR0 approval workflow |
| `CORE_CLAIM_FPC_CLASS_ID` | Wallet team's ClaimFPC class ID for the intended Aztec release |
| `CORE_MAX_SPEND_WEI` | Etherplan maximum L1 spend per signer, in wei |
| `CORE_TOKEN_NAME` | L2 token name |
| `CORE_TOKEN_SYMBOL` | L2 token symbol |
| `CORE_TOKEN_DECIMALS` | L2 token decimals, 0–255 |
| `CORE_AZTEC_LOCAL` | `true` only for a local Aztec node that skips real proofs; otherwise `false` |

Secrets:

| Name | Value |
| --- | --- |
| `L1_RPC_URL` | L1 RPC endpoint |
| `AZTEC_NODE_API_KEY` | Aztec node API key |
| `L1_DEPLOYER_PRIVATE_KEY` | L1 deployment signer key |
| `L2_DEPLOYER_SECRET` | L2 deployment account secret |
| `CORE_CLAIM_FPC_PASSWORD_HASH` | Private ClaimFPC constructor input used to derive the beneficiary |
| `PORTAL_OWNER_KEYSTORE_JSON` | JSON keystore for the Portal owner |
| `PORTAL_OWNER_KEYSTORE_PASSWORD` | Password for that keystore |

The workflow requires a clean committed checkout, then calls
[the input preparer](../tools/deploy/prepare_core_inputs.mjs) to validate the
seed, combine it with the environment chain and write `main.ethpvars` under ignored
`dist/core-deployment/<environment>/<bridge ID>/`. That file contains the
non-salt core variables plus the bridge's `mixer`. The two owner addresses
come from the environment's SSM inputs; `PORTAL_OWNER` also becomes
Etherplan's planning owner. For a local run, build the deploy tools, set
`PORTAL_OWNER`, `CORE_CLAIM_FPC_CLASS_ID`, and `CORE_CLAIM_FPC_PASSWORD_HASH`,
then run `node tools/deploy/prepare_core_inputs.mjs brg-v1 dev
dist/core-deployment/dev/brg-v1/main.ethpvars`. The entrypoint checks the
environment's genesis hash against the L1 RPC before deployment.
The [deployment entrypoint](../tools/deploy/bash/bridge/deploy_bridge_contracts.sh)
creates temporary keystore and password files for `cast`, removes them when
the step ends, and passes `main.ethpvars` to `deploy_bridge`. It checks
that the workspace matches the selected environment and derived bridge ID.
It adds the clean Git SHA, the published seed reference, and rollup version to `core.json`,
then publishes the receipt to the releases bucket at
`oxide-poc/<environment>/deployments/bridge/<bridge ID>/<receipt-sha256>.json`
and moves the bridge's `current.json` to it. The workflow uploads both
`core.json` and its exact `{path,sha256}` reference as an Actions artifact. A
rerun that verifies the same bridge returns the current reference rather
than replacing deployment transaction hashes with `reused` results; a rerun
whose periphery contracts differ publishes a new revision
([core revisions](deployment-composition.md#core-revisions)). The publishing role needs S3 list, read, head, and
conditional put access for this prefix, plus use of the releases KMS key.
The configuration reaches the coordinator as process environment variables,
which also provides a place to load values from SSM later without changing the
coordinator command. Fill in the selected
[`etherplan/backends/<environment>.json`](../etherplan/backends/staging.json) file
before dispatch; CI requires it and assumes `AWS_DEPLOYMENT_ROLE_ARN` through
GitHub OIDC. Etherplan keeps state and the encrypted transaction journal in the
remote backend and archives plans in S3. The workflow uploads the saved plan
even after failure. To resume an interrupted apply, restore that plan artifact
to `.etherplan/<workspace>/plan.json` in the core spec directory and run the
`apply` phase with the same spec inputs; review the remote status and chain first.
The input preparer derives the L2 FPC beneficiary from the class ID, private
password hash, and a stable public salt derived from the environment and
bridge ID (`oxide:claim-fpc:salt:v2:<environment>/<bridge ID>`, reduced into
the field). It also derives the L2 token salt from the same scope with the
`l2-token` purpose. The deployment receipt publishes both salts and the
beneficiary; the password hash remains secret.
The dev chain pins were checked against the published staging v4 manifest
and read from Sepolia. The dev seed's withdrawal feed is the ETH/USD feed used by the v12
WithdrawalSubsidy, with the current runtime hash pinned; check that its data
remains fresh at deployment time. The rate, global limit, and FPC cut use the v12 Portal values as provisional
dev settings. Etherplan 0.0.8-beta uses the bridge's mixer,
`oxide/<environment>/<bridge ID>`, as the core project's salt mixer; the
generated file contains no L1 salts. Changing the environment or the ID
changes every derived L1 salt and predicted address. An
existing workspace deployed with explicit salts will report salt conflicts
if changed to derived salts. The manual `deploy_bridge` command still
accepts `L2_DEPLOYMENT_SALT`, while the seed workflow derives it.
