# Etherplan release specs

Each release is one Etherplan project. `main.ethp` is the required entry point
and contains the deployment's primary resources. L1 operations, stealth deposit,
and resolver fit entirely in that file. Core and name registration keep their
larger sets of typed inputs in `variables.ethp`; core also keeps its verifiers,
subsidies, and conditional Sky resources in separate files. Sky inputs live in
`sky_variables.ethp`. Etherplan loads all
root-level `.ethp` files in a project together. The inputs cover chain, owner,
external contract, fee, deployment ID, and runtime pins. The
`main.local.ethpvars` overlay contains the values from the local 31337
rehearsal. Select it with `--workspace local`; Etherplan keeps that workspace's
state and journal in `.etherplan/local/` beside the spec.

For a remote backend, fill in `backends/dev.json`, `backends/staging.json`, or
`backends/prod.json`. Each file holds the AWS region, DynamoDB table, S3 plan
bucket, symmetric KMS key ARN, and confirmation count. The helper normally
selects the file by workspace. For a deployment workspace such as `dev__alpha`,
set `TARGET_ENVIRONMENT=dev` to reuse `backends/dev.json`. The helper
adds the spec directory as `scope.project`, uses the full workspace as
`scope.environment`, and defaults `scope.label` to `main`. AWS credentials
come from the runner environment. The `REPLACE_` placeholders prevent a remote
run until configured. Deployments on the same chain that share a signer must
use the same DynamoDB table, even across environments.

Etherplan 0.0.7-beta derives CREATE2 salts from each project's top-level
`mixer`. Every spec takes it as the `mixer` variable, and the deploy tooling
passes the unit's mixer, `oxide/<environment>/<unit ID>`: the bridge ID for
core, the channel ID for L1 operations and the name stack ID for the three
name-stack projects. `corepack yarn deploy unit_id KIND ID --mixer` prints it.
Each deployable contract uses `salt = derive`, so a `.ethpvars` file needs one
mixer instead of contract-specific salts. Keep it stable for repeat plans. A
changed mixer changes predicted addresses and conflicts with saved deployment
state. The local overlays keep their original mixer strings, so the
rehearsal's pinned addresses stay put.

`tools/deploy/bash/etherplan/etherplan_workspace.sh ENVIRONMENT UNIT_ID` makes an
unambiguous workspace such as `dev__brg-v1`. The L1 operations
Etherplan project stores the executor; Broadcaster deployment needs a matching
receipt outside Etherplan.

| Release | Spec |
| --- | --- |
| Core L1 contracts | [core](core/main.ethp) |
| Stealth deposit | [stealth-deposit](stealth-deposit/main.ethp) |
| Name registration | [name-registration](name-registration/main.ethp) |
| Resolver | [resolver](resolver/main.ethp) |
| L1 operations | [l1-operations](l1-operations/main.ethp) |

The core project deploys `ProverSubsidy` and `FirstProverProofSubmitter` for its Portal. It also deploys
`WithdrawalSubsidy` when `withdrawalSubsidyEnabled = true`, using the core
`PlainWithdrawalExecutor` and a verified ETH/USD feed. New workspaces default
to enabled. The local overlay leaves withdrawal disabled because that
rehearsal has no feed. `SIPAFactory` stays in the stealth-deposit project;
that project deploys `DepositSubsidy` when its feed and policy inputs are
enabled. The name-registration project deploys and blesses `UpdateMetadataSIPA`.
Subsidy rates come from the checked-in seed's `policies` object, while only
the serialized `deployment` object is published and hashed as the bridge seed.
Subsidy balances must be funded separately; an empty reserve quotes zero.
The local overlays still pin external addresses and code hashes from the
earlier rehearsal. Refresh those pins from verified outputs when deploying
with a new mixer or on a fresh chain.

Build the required artifacts before validation. For example:

```sh
(cd etherplan/core && node ../../node_modules/etherplan/dist/cli.js validate --workspace local)
(cd etherplan/core && node ../../node_modules/etherplan/dist/cli.js compile --workspace local)
```

For another environment, add a `main.<workspace>.ethpvars` beside the same
release spec, supply every required variable, and pass `--workspace <workspace>`
to **plan, apply, and verify**. Use a distinct workspace name for every target
chain or deployment scope. Review addresses and code hashes against that
chain, including dependencies deployed by earlier releases. Keep signer keys
in the process environment. A saved plan is bound to the compiled variable
values, so use the same overlay and any `--var` overrides at apply time.

Etherplan 0.0.7-beta requires `init` before using an AWS backend in a new
checkout or workspace. `run_etherplan` runs it automatically before the first
remote plan, apply, or verify when the local init marker is absent. Init checks
the connected chain and AWS table, bucket, and KMS key, then creates or checks
the empty scoped state item. It needs `ETH_RPC_URL`, AWS credentials with init
permissions, and the same variable files or overrides as the later commands.
For an explicit check, run `corepack yarn deploy run_etherplan init etherplan/core
<workspace> --var-file <values.ethpvars>` (substitute the release directory).
After changing a backend file, review the new target and rerun that command
with `--reconfigure`. Init will reject existing local state, journal, or
recovery plans in that workspace; this setup does not migrate them.

The deployment helper forwards target inputs to all phases. A target script
can set its workspace and override values supplied by its overlay:

```sh
corepack yarn deploy run_etherplan plan etherplan/core "$TARGET_WORKSPACE" \
  --var-file "$TARGET_VARS_FILE" \
  --var "chainId=$TARGET_CHAIN_ID" \
  --var "mixer=$(corepack yarn deploy unit_id bridge "$BRIDGE_ID" --mixer)"
```

Pass those same arguments to `run_etherplan apply`. Apply verifies every
resource before writing state; use `run_etherplan verify` for a later fresh
drift check. For a manual name-registration run, a `namestack_id` or build
change also requires new
values for `accountFactoryCodeHash` and `accountImplementationCodeHash`.

The staged name-stack workflow reads owner and fee values
from a checked-in [Etherplan profile](profiles/name-stack/README.md) at
`profiles/name-stack/<environment>/<namestack_id>.ethpvars`. It generates
separate temporary variables for the three Etherplan projects while deriving
bridge and operations addresses from verified receipts.

For multiple deployers, set `ETHERPLAN_DEPLOYERS` to an ordered comma-separated
address list and supply the matching ordered `DEPLOYER_PRIVATE_KEYS` for apply.
Pass `--parallel` to both helper phases. Etherplan assigns only resources marked
`sender_independent = true` to secondary deployers; none of these release specs
currently have that declaration. Review the saved plan with `etherplan schedule`
before applying. See the [deployment helper](../tools/deploy/README.md).

The name-registration spec declares `creation_proof_mode = "pinned_runtime"`
only for `OxideAccountFactory`. Its local overlay pins the parent and
constructor-created `OxideAccount` runtime hashes from the current build.
Recompute both pins from the exact build, salt, CREATE2 factory, and constructor
inputs before planning another build or environment. The staged workflow does
this in `name_stack_inputs registration`: it deploys the job's built factory
through the same CREATE2 factory and `namestack_id` salt on a local Anvil chain
with the target chain ID and reads both runtime hashes. Plan review then
requires the saved plan to place and pin the factory exactly as computed
before anything is signed. The pin must be committed
before signing; a previously signed deployment cannot gain this creation
proof retroactively. See the [name-registration runbook](../docs/name-registration-deployment.md).

The [core deployment runbook](../docs/deployment-pipeline.md) and the other
release runbooks show build, plan, and apply commands. The
[AWS backend test](../docs/etherplan-005-aws-remote-stress.md) covers all five
release specs with shared remote state and an interrupted-runner recovery. The
[0.0.5-beta stress report](../docs/etherplan-005-live-stress.md) covers the split
projects. The historical [0.0.4-beta stress report](../docs/etherplan-004-live-stress.md)
and [0.0.3-beta report](../docs/etherplan-003-live-stress.md)
record earlier behavior and the replay failure.
