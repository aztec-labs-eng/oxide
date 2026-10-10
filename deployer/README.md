# Deployment tools

`@oxide/deployer` contains the operator and CI commands for release artifacts,
the deployment catalog, and one-shot local contract deployment calls. It is built
with strict TypeScript and uses the root Yarn lockfile. Run from the repository root:

```sh
corepack yarn install --immutable
corepack yarn deploy:build
corepack yarn deploy help
corepack yarn deploy:test
```

TypeScript commands: `setup_l1_dependencies`, `check_contract_constants`,
`build_refund_verifiers`, `build_bridge_l1_contracts`, `build_l1_stealth_deposit_contracts`,
`build_l1_name_registration_contracts`, `build_l1_operation_executor_contract`,
`build_l1_resolver_contracts`,
`generate_l1_abis`,
`build_l2_token`, `deploy_l2_token`, `build_l2_broadcaster`,
`deploy_l2_broadcaster`,
`build_tee_host_bundle`, `build_tee_proxy_bundle`, `publish_tee_host_bundles`,
`build_tee_service_image`, `publish_tee_service_image`, `publish_service_record`,
`publish_host_release`, `prepare_fleet`, `publish_fleet`, `names_smoke`, `compose_deployment`,
`publish_deployment_manifest`, `load_aws_params`, `seed_aws_params`,
`run_cmd_with_bridge_params`, `prepare_bridge_inputs`, `resolve_tee_host_ami`,
and `unit_id`.

The TypeScript sources are grouped by deployment area: `bridge/`, `channel/`,
`resolver/`, `relayer/`, and `tee/`. Cross-area contract build commands live in
`contracts/`, deployment composition and manifest commands in `composer/`,
and shared catalog, record, and environment helpers in `lib/`. AWS parameter
lookup lives in `lib/aws_param_helpers.ts`; the loading and seeding commands
sit beside `cli.ts` because they span deployment areas. The Etherplan signer
is an external module in `etherplan/`. `cli.ts` stays at
the root so the operator entrypoint remains `dist/cli.js`; tests stay in `test/`.
The former command names `build_l1_contracts`, `build_l2_contracts`, and
`build_resolver_l1_abis` remain accepted as compatibility aliases.

`publish_deployment_manifest DEPLOYMENT_ID MAJOR_VERSION BUCKET ENVIRONMENT
[--bump minor|patch]` publishes the composed entry under the `vX` public path.
Bridge entries go to `bridges/releases.json` and `bridges/current.json`; app
entries go to `apps/releases.json` and `apps/current.json`.
An entry with a channel also goes to the environment's `releases.json`, labelled
by its deployment ID for relayers. The environment has no `current.json`.
The first entry for major version `X` is labelled `vX.0.0`. Each new deployment
ID gets the next patch version by default; `--bump minor` increments the minor
version and resets the patch to zero. Republishing an existing deployment ID
keeps its label. The publisher reads versions from the category's `releases.json`.
It writes `{ "schemaVersion": "4", "deployments": [...] }` for both new and
existing release lists. Public releases omit catalog entry warnings, including
warnings on older releases when their list is updated.

`unit_id KIND ID [--mixer]` checks a unit ID against the one grammar every
unit shares: a lowercase DNS label of at most 32 characters, using letters,
digits and internal hyphens. For example, `brg-sky-v3` is valid for any kind.
The coordinator takes a shared `unit_tag` of 1–15 characters, such as `sky-v3`,
and defaults to IDs `brg-<tag>`, `chn-<tag>`, `flt-<tag>`, `acc-<tag>`,
`nc-<tag>`, `rop-<tag>` and `dep-<tag>` when no ID override is supplied.
Relayers are deployed separately with their own IDs. The command prints the ID
or, with `--mixer`, the unit's Etherplan mixer `oxide/<environment>/<ID>` in
`TARGET_ENVIRONMENT`.
Bash scripts and workflows call it instead of carrying their own regexes;
`lib/unit_id.ts` owns the grammar, and `test_unit_id` checks the literal
copies in Terraform, shell and the registrar against it. Every unit's
receipts share one record shape and one revision library, `unit_record.ts`:
a prepare step refuses to change an anchored value under an existing ID, and
a publish step writes a revision only when the stage, dependencies or facts
changed and `current.json` still names the revision prepare saw.

Relayer deployment uses TypeScript commands `relayer_prepare`,
`relayer_check_inputs`, `relayer_check_secrets`,
`relayer_publish_image`, `relayer_start`, `relayer_check`, and
`relayer_publish_verified` for receipt
resolution, validation, AWS operations, and receipt publication. Bash scripts `build_relayer_image`,
`apply_relayer_foundation`, and `apply_relayer_runtime` handle CLI build/apply sequencing. See the
[relayer deployment guide](../infra/relayer/README.md) for the local order.

Shell commands: `build_enclave`, `publish_enclave`, `check_tee_eif`,
`check_tee_pcr0`, `tee_pcr0_approval`, `initialize_portal`, `run_etherplan`,
and `deploy_bridge`. `src/cli.ts` invokes the corresponding grouped script in `bash/`
with Bash or sh and passes through its output and exit status. Each script can
also be run directly with its interpreter.

`tee_pcr0_approval {simulate|approve} HOST_REFERENCE_JSON [TRANSACTION_HASH]`
verifies a catalog host release and checks Portal state. Approval mode requires
the token to be present at the Aztec node's checkpointed tip and the owner keystore;
it submits once, or verifies the supplied transaction hash after an
interruption.

`deploy_bridge [WORKSPACE] [--var name=value] [--var-file path.ethpvars]...`
builds the refund verifiers and bridge L1/L2 artifacts, runs Etherplan's bridge
plan/apply sequence, deploys or reuses the L2 token, and initializes the
Portal only after the token is verified at `CHECKPOINTED` on the Aztec node.
Set `L1_RPC_URL` for the primary L1 RPC. Optionally set
`ETH_VERIFICATION_RPC_URL` to a separate RPC on the same chain for Etherplan's
creation replay fallback; CI maps `L1_VERIFICATION_RPC_URL` to this
fallback. An explicit `ETH_RPC_URL` overrides the primary RPC for a local
saved-plan retry. Also set `AZTEC_NODE_URL` and, when the node requires an
`x-api-key` header, `AZTEC_NODE_API_KEY`. Set the `ETHERPLAN_*` planning inputs,
`L2_TOKEN_NAME`, `L2_TOKEN_SYMBOL`, `L2_TOKEN_DECIMALS`, and
`L2_DEPLOYMENT_SALT`. The bridge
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
addresses and the initialization transaction hash when a call was sent.
For noninteractive initialization, set `OWNER_KEYSTORE_PASSWORD_FILE` to a
readable file containing the keystore password. The
[manual dispatch workflow](../.github/workflows/bridge-deploy.yml)
writes that file from the password it loads from SSM. Local runs can load the
bridge inputs from SSM with `corepack yarn deploy run_cmd_with_bridge_params -- COMMAND [ARGS...]`.

The bridge dispatch derives its ClaimFPC beneficiary before planning L1 contracts.
Set environment variable `BRIDGE_CLAIM_FPC_CLASS_ID` to the wallet team's compiled
class ID. The secret `BRIDGE_CLAIM_FPC_PASSWORD` is the password that authorizes
ClaimFPC `configure`; the seeder generates a random 31-character one unless a
value is supplied. The dispatch hashes it the way ClaimFPC's `password_hash_of`
does (the password zero-filled to 31 bytes, read big-endian as one field, then
poseidon2) and passes the hash as the private constructor input.
`derive_claim_fpc_address BRIDGE_ID` computes a stable, public salt from
`TARGET_ENVIRONMENT` and the bridge ID (`oxide:claim-fpc:salt:v2:<environment>/<bridge ID>`,
reduced into the field) and prints the beneficiary, class ID, and salt
without printing the password or its hash. The workflow writes the beneficiary to
`main.ethpvars` and puts the three public values in `bridge.json`. It
separately derives the L2 token's public salt from the same environment and
ID with the `l2-token` purpose and records it under `l2Deployment.salt`;
`BRIDGE_TOKEN_SALT` is not needed for the target-file workflow.
The wallet team's ClaimFPC deployment must use its published salt and the same
class ID and password.

The bridge entrypoint requires a clean Git tree before building or deploying. It
writes generated inputs, logs, `bridge.json`, and `bridge-ref.json` under ignored
`dist/bridge-deployment/<environment>/<bridge-id>/`. The receipt records the
source commit, target SHA256, L1 genesis, rollup version, deployment addresses,
and verification results. `publish_bridge_receipt BRIDGE_JSON RELEASES_BUCKET`
stores it at `oxide-poc/<environment>/deployments/bridge/<bridge ID>/<sha256>.json`,
moves the bridge's `current.json` and returns `{path,sha256}`. On a rerun,
it returns the current revision if the bridge facts match, preserving the
original transaction hashes; a run whose periphery contracts differ
publishes a new revision.
`bridge_current BUCKET BRIDGE_ID OUT_DIR` writes the current revision and its
reference for the bridge run's plan check.
`fetch_bridge_receipt REF_JSON OUTPUT_JSON RELEASES_BUCKET` reads that catalog path and checks its byte hash and namespace before writing to an ignored path.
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
When `etherplan/.backend/<workspace>.json` exists, the helper uses its AWS
backend for plan, apply, verify, and status. On the first remote plan, apply,
or verify in a checkout, it runs Etherplan 0.0.8-beta `init` to check the chain
and backend resources and establish the scoped state. The helper's `init` phase
also runs that check explicitly; pass `--reconfigure` to that phase after
reviewing a changed backend target. Init needs `ETH_RPC_URL`, AWS credentials
with initializer permissions, and the same variable arguments as plan. Existing
local state, journal, or recovery plans in that workspace must be removed
separately if they are disposable; the helper does not migrate them. For a unit's workspace such as
`dev__brg-v1`, set `TARGET_ENVIRONMENT=dev` to use
`etherplan/.backend/dev.json` while keeping state and journals separate. Use
`deployer/bash/etherplan/etherplan_workspace.sh ENVIRONMENT UNIT_ID` to derive
the workspace consistently; it checks the ID against the shared grammar. Remote apply uses
`deployer/dist/etherplan/etherplan_signer.js` with the existing signer-key environment
variables; set `ETHERPLAN_SIGNER_MODULE` to use another signer. Set
`ETHERPLAN_REQUIRE_BACKEND=1` in CI to fail if the selected backend config is
missing. See [the backend files](../etherplan/.backend/dev.json) for the fields.

`build_l1_stealth_deposit_contracts` compiles `SIPAFactory` and `DepositSIPA`
into `dist/l1_stealth_deposit/artifacts/`. Its output is separate from the bridge
L1 artifacts. The [name-core spec](../etherplan/name-core/main.ethp) deploys them.

`build_l1_operation_executor_contract` and `build_l2_broadcaster` write separate
artifact directories. `run_l1_operations PHASE ENVIRONMENT
CHANNEL_ID` derives the independent channel workspace and selects that
environment's remote Etherplan backend for the L1 executor. It also passes
the channel's Etherplan mixer, `oxide/<environment>/<channel ID>`.

`build_l1_name_registration_contracts` compiles the name, account, and
registration contracts into `dist/l1_name_registration/artifacts/`. The
[accounts spec](../etherplan/accounts/main.ethp) deploys the registries and the
account factory; name-core deploys the rest.

`build_l1_resolver_contracts` compiles the pinned resolver verifier and
Resolver into `dist/l1_resolver/artifacts/`. Name-core deploys them and points
the NameRegistry at the Resolver.

`generate_l1_abis` compiles production Solidity sources and the canonical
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

The name system is three units. **accounts** (`acc-*`) deploys the permanent
`NameRegistry`, `AccountMetadataRegistry` and account factory. **name-core**
(`nc-*`) deploys the replaceable contracts and the current bridge's SIPAs, and
points the registry at them. The **resolver operator** (`rop-*`) runs the
gateway and watcher and keeps its entry in the `AccountMetadataRegistry`
pointing at them and at the current bridge. The
[names workflow](../.github/workflows/names-deploy.yml) runs one stage per unit.

`prepare_accounts`, `prepare_name_core` and `prepare_operator` resolve their
inputs and write Etherplan or Terraform variables. `prepare_foundation` needs
only the environment and operator ID, so the
[provision workflow](../.github/workflows/resolver-provision.yml) ensures and
bootstraps the foundation and publishes the image while the name units deploy;
`read_operator_image` reads that image record back for the operator stage.
`prepare_operator --runtime-only` refuses an operator without a deployed revision or
whose bridge Portal moved, and `publish_operator` then keeps the recorded
entry and foundation plan and re-checks the watcher account's funding. `apply_names_release
{accounts|name-core} UNIT_ID VAR_FILE EXTRA_FILE` plans, reviews, applies and
re-plans one Etherplan project. A name plan may deploy and call anything except
with a `conflict` or `unverified` resource (`review_names_plan`). A contract
whose code or constructor inputs changed gets a new address under the same unit
ID, and the calls that point the registry at it repoint it. A repoint call
conflicts until it expects the value the getter holds now: `names_plan_inputs`
takes that value from the first plan when it equals what the current receipt
recorded, and stops when state moved outside the deployer. `publish_accounts`,
`publish_name_core` and `publish_operator` check the live links and publish a
revision. Name-core records the previous bridge's SIPAs and subsidy as
`retired` when a new bridge replaces them, and every receipt records replaced
addresses. `set_operator_entry` repoints the operator entry (Portal, L2 address,
gateway URL) and stops if it holds anything but what the current receipt
recorded. The operator's Terraform commands are `bootstrap_resolver_foundation`,
`read_resolver_foundation`, `ensure_resolver_foundation`, `apply_resolver_runtime`,
`check_resolver_watcher_account`, `configure_resolver_db_url`,
`start_resolver_watcher` and `check_operator_runtime`.

`deployer/rehearsal/names/rehearse.sh` rehearses the two name projects on Anvil
against mock bridge contracts: a first deployment, a new bridge, a fee change
that replaces and repoints the controller, a deposit-config change, and state
changed outside the deployer.

Each bridge chooses its L2 with `rollupVersion` in its seed; the environment
profile holds only the L1 and the Aztec Registry. `select_l2 [--github-env]
{--rollup-version VERSION | BUCKET REVISION_REF}` exports `ROLLUP_VERSION` and the
Aztec node URL for a bridge's L2 (the unit's own L2, or its bridge's): the
per-L2 `L2_AZTEC_NODE_URL` when one is set, else `AZTEC_NODE_URL`. It checks that
the node serves that rollup version. A channel serves one L2, which is part of
its anchor.

`names_smoke` runs registration and CCIP checks against one set of accounts,
name-core and operator revisions. It takes an optional verified relayer ref for
the funded-deposit step; the relayer is not an entry dependency or part of the
smoke state identity. The composer discovers a serving relayer from the catalog,
its public releases list and its recorded policy. Without one, smoke records a
skipped deposit and the app entry carries `funded-deposit-smoke-skipped`.
Fresh evidence is required when the bridge, accounts, name-core or operator
moves, or when a relayer begins serving a previously skipped Portal. A passed
deposit checks that its sweep went through the entry's channel executor.

`build_tee_host_bundle OUTPUT_FILE` packages the fixed host executable and
four systemd units into a repeatable tar.gz archive.

`build_tee_service_image {registrar|router} BUILD_RECEIPT_FILE` builds a
`linux/amd64` image into local Docker and writes its image ID and source commit.
`publish_tee_service_image BUILD_RECEIPT_FILE ECR_REPOSITORY_URI TAG` requires
an immutable-tag ECR repository in `AWS_REGION` (`eu-west-2` by default),
checks the local image and source revision, and prints an immutable image-digest
receipt. An existing tag is reusable only when its remote config digest equals
the local image ID.

`publish_catalog_artifact` and `publish_tee_host_bundles` write immutable
SHA-named artifact keys. `publish_host_release` combines the bridge reference,
EIF, measurements, and host bundles into one record without selecting an AMI.
`prepare_fleet` reads the explicit references or the last verified S3 pointer,
validates the selected records, refuses a bridge other than the fleet's own
after its first rollout, and writes temporary Terraform variables.
`publish_fleet` requires applied outputs and readiness evidence before it
publishes an immutable fleet record and conditionally advances `current.json`;
a rollout that changes nothing publishes nothing.
The [Terraform guide](../infra/tee/README.md) shows the workflow handoffs.
