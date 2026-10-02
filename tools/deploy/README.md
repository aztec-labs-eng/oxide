# Deployment tools

`@oxide/deploy-tools` contains the operator and CI commands for release artifacts,
the deployment catalog, and one-shot local contract deployment calls. It is built
with strict TypeScript and uses the root Yarn lockfile. Run from the repository root:

```sh
corepack yarn install --immutable
corepack yarn deploy:build
corepack yarn deploy help
corepack yarn deploy:test
```

TypeScript commands: `setup_l1_dependencies`, `check_contract_constants`,
`build_refund_verifiers`, `build_l1_contracts`, `build_l1_stealth_deposit_contracts`,
`build_l1_name_registration_contracts`, `build_l1_operation_executor_contract`,
`build_l1_resolver_contracts`,
`build_resolver_l1_abis`,
`build_l2_contracts`, `deploy_l2_token`, `build_l2_broadcaster`,
`deploy_l2_broadcaster`,
`build_tee_host_bundle`, `build_tee_proxy_bundle`, `publish_tee_host_bundles`,
`build_tee_service_image`, `publish_tee_service_image`, `publish_service_record`,
`publish_host_release`, `prepare_fleet`, `publish_fleet`, `name_stack_smoke`, `compose_deployment`,
`publish_deployment_manifest` ([deployment composer and public publisher](../../docs/deployment-composition.md)),
and `unit_id`.

`unit_id KIND ID [--mixer]` checks a unit ID against the one grammar every
unit shares: 1-4 lowercase letters followed by `-vN`, with a positive `N`,
no leading zeroes, and at most 32 characters. For example, `sky-v2` is valid
for any kind. The coordinator defaults to `brg`, `chn`, `flt`, `rly`, `ns` and
`dep` when no ID override is supplied. The command prints the ID or, with `--mixer`, the unit's
Etherplan mixer `oxide/<environment>/<ID>` in `TARGET_ENVIRONMENT`.
Bash scripts and workflows call it instead of carrying their own regexes;
`lib/unit_id.ts` owns the grammar, and `test_unit_id` checks the literal
copies in Terraform, shell and the registrar against it. Every unit's
receipts share one record shape and one revision library, `unit_record.ts`
([unit workflow contracts](../../docs/deployment-workflow-contracts.md#one-record-shape)):
a prepare step refuses to change an anchored value under an existing ID, and
a publish step writes a revision only when the stage, dependencies or facts
changed and `current.json` still names the revision prepare saw.

Relayer deployment uses TypeScript commands `relayer_prepare`,
`relayer_current_refs`, `relayer_check_inputs`, `relayer_check_secrets`,
`relayer_publish_image`, `relayer_start`, `relayer_restart`, `relayer_check`,
`relayer_publish_deployed`, and `relayer_publish_verified` for receipt
resolution, validation, AWS operations, and receipt publication. Bash scripts `build_relayer_image`,
`apply_relayer_foundation`, `apply_relayer_runtime`, and
`set_relayer_submission` handle CLI build/apply sequencing. See the
[relayer deployment guide](../../infra/relayer/README.md) for the local order.

Shell commands: `build_enclave`, `publish_enclave`, `check_tee_eif`,
`check_tee_pcr0`, `tee_pcr0_approval`, `initialize_portal`, `run_etherplan`,
and `deploy_bridge`. `src/cli.ts` invokes the corresponding grouped script in `bash/`
with Bash or sh and passes through its output and exit status. Each script can
also be run directly with its interpreter.

`tee_pcr0_approval {simulate|approve} HOST_REFERENCE_JSON [TRANSACTION_HASH]`
verifies a catalog host release and checks Portal state. Approval mode requires
the token to be present at the Aztec node's checkpointed tip and the owner keystore;
it submits once, or verifies the supplied transaction hash after an
interruption. See the
[approval guide](../../docs/tee-release-approval.md).

`deploy_bridge [WORKSPACE] [--var name=value] [--var-file path.ethpvars]...`
builds the refund verifiers and core L1/L2 artifacts, runs Etherplan's core
plan/apply sequence, deploys or reuses the L2 token, and initializes the
Portal only after the token is verified at `CHECKPOINTED` on the Aztec node.
Set `L1_RPC_URL` for the primary L1 RPC. Optionally set
`ETH_VERIFICATION_RPC_URL` to a separate RPC on the same chain for Etherplan's
creation replay fallback; CI maps `L1_VERIFICATION_RPC_URL` to this
fallback. An explicit `ETH_RPC_URL` overrides the primary RPC for a local
saved-plan retry. Also set `AZTEC_NODE_URL` and, when the node requires an
`x-api-key` header, `AZTEC_NODE_API_KEY`. Set the `ETHERPLAN_*` planning inputs,
`L2_TOKEN_NAME`, `L2_TOKEN_SYMBOL`, `L2_TOKEN_DECIMALS`, and
`L2_DEPLOYMENT_SALT`. The core
Etherplan vars must include `mixer`, the bridge's `oxide/<environment>/<bridge ID>`;
Etherplan 0.0.8-beta derives each L1 CREATE2 salt from it. The L2 deployment
salt remains a separate input. Supply
`DEPLOYER_PRIVATE_KEY`, `AZTEC_DEPLOYER_SECRET`, and `OWNER_KEYSTORE` when their
respective deployment steps need them. `AZTEC_LOCAL=true` selects sponsored
local deployment; remote networks use real proofs. Both wait for a checkpoint
before Portal initialization. A proven-state gate before owner renounce is a
later step. An AWS backend supplies its confirmation
count to Portal initialization; the dev Sepolia backend uses 1 L1 confirmation.
The final output line is JSON with both
addresses and the initialization transaction hash when a call was sent. See
the [coordinator guide](../../docs/core-deployment-shell-coordinator.md).
For noninteractive initialization, set `OWNER_KEYSTORE_PASSWORD_FILE` to a
readable file containing the keystore password. The
[manual dispatch workflow](../../.github/workflows/core-contract-deploy.yml)
writes that file from the password it loads from SSM. Local runs can load the
core inputs from SSM with [`with_deploy_env.mjs`](../../infra/root/scripts/with_deploy_env.mjs).

The core dispatch derives its ClaimFPC beneficiary before planning L1 contracts.
Set environment variable `CORE_CLAIM_FPC_CLASS_ID` to the wallet team's compiled
class ID and secret `CORE_CLAIM_FPC_PASSWORD_HASH` to its private constructor
input. `derive_claim_fpc_address BRIDGE_ID` computes a stable, public salt from
`TARGET_ENVIRONMENT` and the bridge ID (`oxide:claim-fpc:salt:v2:<environment>/<bridge ID>`,
reduced into the field) and prints the beneficiary, class ID, and salt
without printing the password hash. The workflow writes the beneficiary to
`main.ethpvars` and puts the three public values in `core.json`. It
separately derives the L2 token's public salt from the same environment and
ID with the `l2-token` purpose and records it under `l2Deployment.salt`;
`CORE_TOKEN_SALT` is not needed for the target-file workflow.
The wallet team's ClaimFPC deployment must use its published salt and the same
class ID and password hash.

The core entrypoint requires a clean Git tree before building or deploying. It
writes generated inputs, logs, `core.json`, and `core-ref.json` under ignored
`dist/core-deployment/<environment>/<bridge-id>/`. The receipt records the
source commit, target SHA256, L1 genesis, rollup version, deployment addresses,
and verification results. `publish_core_receipt CORE_JSON RELEASES_BUCKET`
stores it at `oxide-poc/<environment>/deployments/bridge/<bridge ID>/<sha256>.json`,
moves the bridge's `current.json` and returns `{path,sha256}`. On a rerun,
it returns the current revision if the bridge facts match, preserving the
original transaction hashes; a run whose periphery contracts differ
publishes a new revision ([core revisions](../../docs/deployment-composition.md#core-revisions)).
`core_current BUCKET BRIDGE_ID OUT_DIR` writes the current revision and its
reference for the core run's plan check.
`fetch_core_receipt REF_JSON OUTPUT_JSON RELEASES_BUCKET` reads that catalog path and checks its byte hash and namespace before writing to an ignored path.
The TEE release workflow consumes this reference.

`run_etherplan {init|plan|apply|verify|all|status} SPEC_DIRECTORY [WORKSPACE]` requires
`main.ethp` in the release directory and loads all its root-level `.ethp`
files. It selects `local` by default, or an explicit workspace (also accepted
through `ETHP_WORKSPACE`), and saves the plan at
`.etherplan/<workspace>/plan.json` there. It forwards repeatable
`--var name=value` and `--var-file path.ethpvars` arguments after the workspace.
Pass `--parallel` to both `plan` and `apply` (or to `all`) when using multiple
deployers. Set `ETHERPLAN_DEPLOYERS` to their comma-separated addresses in the
same order as the comma-separated `DEPLOYER_PRIVATE_KEYS` supplied for apply.
Review `etherplan schedule --plan .etherplan/<workspace>/plan.json` from the
project directory before applying. Only contracts explicitly marked
`sender_independent = true` can use secondary deployers; the current Oxide
release specs do not set that attribute.
Use the same workspace and variable arguments for every phase.
Set `ETH_RPC_URL`, `ETHERPLAN_DEPLOYERS`, `ETHERPLAN_OWNER`, and
`ETHERPLAN_MAX_SPEND_WEI` for `plan` or `all`. For `apply` or `all`, supply a
single signer key in `DEPLOYER_PRIVATE_KEY`, multiple keys in
`DEPLOYER_PRIVATE_KEYS`, or an external signer.
The `all` phase validates, plans, and applies the saved plan. Apply verifies
every resource before recording success. Use `verify` later for a fresh drift check.
When `etherplan/backends/<workspace>.json` exists, the helper uses its AWS
backend for plan, apply, verify, and status. On the first remote plan, apply,
or verify in a checkout, it runs Etherplan 0.0.8-beta `init` to check the chain
and backend resources and establish the scoped state. The helper's `init` phase
also runs that check explicitly; pass `--reconfigure` to that phase after
reviewing a changed backend target. Init needs `ETH_RPC_URL`, AWS credentials
with initializer permissions, and the same variable arguments as plan. Existing
local state, journal, or recovery plans in that workspace must be removed
separately if they are disposable; the helper does not migrate them. For a unit's workspace such as
`dev__brg-v1`, set `TARGET_ENVIRONMENT=dev` to use
`etherplan/backends/dev.json` while keeping state and journals separate. Use
`tools/deploy/bash/etherplan/etherplan_workspace.sh ENVIRONMENT UNIT_ID` to derive
the workspace consistently; it checks the ID against the shared grammar. Remote apply uses
`tools/deploy/etherplan_env_signer.mjs` with the existing signer-key environment
variables; set `ETHERPLAN_SIGNER_MODULE` to use another signer. Set
`ETHERPLAN_REQUIRE_BACKEND=1` in CI to fail if the selected backend config is
missing. See [the backend files](../../etherplan/backends/dev.json) for the fields.

`corepack yarn etherplan:stress` rehearses all five split projects on a fresh Aztec
local L1 chain. Build the L1 artifacts and start `aztec start --local-network`
first. The runner checks apply, verify, repeat plans, two workspaces, a new
split-file resource, and expected errors. It saves evidence under ignored
`.context/etherplan-live-005/`. See the [stress report](../../docs/etherplan-005-live-stress.md).

`build_l1_stealth_deposit_contracts` compiles `SIPAFactory` and `DepositSIPA`
into `dist/l1_stealth_deposit/artifacts/`. Its output is separate from the core
L1 artifacts. The local Etherplan spec and runbook are in
[`etherplan/stealth-deposit/main.ethp`](../../etherplan/stealth-deposit/main.ethp)
and [`docs/stealth-deposit-deployment.md`](../../docs/stealth-deposit-deployment.md).

`build_l1_operation_executor_contract` and `build_l2_broadcaster` write separate
artifact directories. The [L1 operations runbook](../../docs/l1-operations-deployment.md)
covers their deployment and verification. `run_l1_operations PHASE ENVIRONMENT
CHANNEL_ID` derives the independent channel workspace and selects that
environment's remote Etherplan backend for the L1 executor. It also passes
the channel's Etherplan mixer, `oxide/<environment>/<channel ID>`.

`build_l1_name_registration_contracts` compiles the name, account, and
registration contracts into `dist/l1_name_registration/artifacts/`.
The separate local Etherplan spec is
[`etherplan/name-registration/main.ethp`](../../etherplan/name-registration/main.ethp).

`build_l1_resolver_contracts` compiles the pinned resolver verifier and
Resolver into `dist/l1_resolver/artifacts/`. The separate
[`resolver spec`](../../etherplan/resolver/main.ethp) and
[`runbook`](../../docs/resolver-deployment.md) cover the four deployments and
the later registry-pointer cutover.

`build_resolver_l1_abis` compiles production Solidity sources and the canonical
EntryPoint, then writes the 39 literal-typed ABI and bytecode modules used by
the resolver image to `yarn-project/l1-contracts/src/abis/`. It clears stale
generated modules, including test fixtures. Run `setup_l1_dependencies` first.
The L1 package's `build:release` excludes its `testing` entry point and mock
deploy helpers; its ordinary `generate` command remains for test builds.

`publish_enclave` and `publish_tee_host_bundles` require a clean committed source
tree. The shell scripts call AWS CLI, Nitro CLI, and `cast` where
needed. The checked-in source
and root `yarn.lock` define the CLI build; `dist/` is generated and
ignored. `publish_tee_host_bundles` prints only its JSON receipt to stdout, so it
can be redirected to a file. Build logs go to stderr.

The [name-stack workflow](../../docs/name-stack-deployment.md) resolves the
host and channel receipts, then composes the three Etherplan projects with
resolver foundation, image publication, runtime, startup, and separate
activation. Its catalog commands include `publish_seed`, `publish_channel`,
`prepare_name_stack`, `review_name_stack_plan`,
`publish_name_stack_plan`, `publish_name_stack_image`,
`publish_name_stack_provisioned`, `verify_name_stack_current`, and
`activate_name_stack`. The bootstrap and runtime commands are
`bootstrap_resolver_foundation`, `apply_resolver_foundation`,
`apply_resolver_runtime`, `check_resolver_watcher_account`,
`configure_resolver_db_url`, `start_resolver_watcher`, and
`check_resolver_pre_relayer`.
`apply_name_stack_release` passes the name stack's mixer,
`oxide/<environment>/<name stack ID>`, as `mixer` when `NAMESTACK_ID` is set,
including for plan, schedule, apply, and verify.

`build_tee_host_bundle OUTPUT_FILE` packages the fixed host executable and
four systemd units into a repeatable tar.gz archive.

`build_tee_service_image {registrar|router} BUILD_RECEIPT_FILE` builds a
`linux/amd64` image into local Docker and writes its image ID and source commit.
`publish_tee_service_image BUILD_RECEIPT_FILE ECR_REPOSITORY_URI TAG` requires
an immutable-tag ECR repository in `AWS_REGION` (`eu-west-2` by default),
checks the local image and source revision, and prints an immutable image-digest
receipt. An existing tag is reusable only when its remote config digest equals
the local image ID. The integrated workflow and local sequence are in
[`docs/tee-release-build.md`](../../docs/tee-release-build.md).

`publish_catalog_artifact` and `publish_tee_host_bundles` write immutable
SHA-named artifact keys. `publish_host_release` combines the core reference,
EIF, measurements, and host bundles into one record without selecting an AMI.
`prepare_fleet` reads the explicit references or the last verified S3 pointer,
validates the selected records, refuses a bridge other than the fleet's own
after its first rollout, and writes temporary Terraform variables.
`publish_fleet` requires applied outputs and readiness evidence before it
publishes an immutable fleet record and conditionally advances `current.json`;
a rollout that changes nothing publishes nothing.
The [release guide](../../docs/tee-release-build.md) and
[Terraform guide](../../infra/tee/README.md) show the workflow handoffs.
