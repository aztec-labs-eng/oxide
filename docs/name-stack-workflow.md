# Name-stack deployment workflow

The manual [GitHub workflow](../.github/workflows/name-stack-deploy.yml) deploys
the stealth-deposit, name-registration, and resolver Etherplan releases, then
the resolver AWS infrastructure. It expects an existing Portal/underlying
deployment, L1 `OperationExecutor`, and L2 `Broadcaster`. It does not deploy a
relayer, change `NameRegistry.resolver`, or run the one-time database bootstrap.

The workflow is one job so the three Etherplan projects can pass verified
addresses between stages. Their state and transaction journals use the AWS
backend for the selected environment and a workspace derived from
`namestack_id`. The resolver image build follows
image preparation and contract artifact builds because they write generated
source files. The build completes before foundation Terraform and contract
deployments; publishing then uses foundation's ECR repository.

## Environment configuration

Select a GitHub deployment environment and enter a stable `namestack_id` when
dispatching the workflow. The ID selects the resolver state keys, AWS resource
names, and the Etherplan workspace shared by the three name-stack projects.
For `dev` and `alpha`, the workspace is `dev__alpha`. The workflow still
serializes runs in the same environment because its public contract inputs
are configured at that level. Set the
following environment variables (public configuration, not signing secrets):

| Variable | Purpose |
| --- | --- |
| `NAME_STACK_L1_DEPLOYERS`, `NAME_STACK_OWNER`, `NAME_STACK_MAX_SPEND_WEI` | Etherplan signers and spend limit. |
| `NAME_STACK_STEALTH_ETHPVARS` | Stealth-deposit inputs, including verified Portal/underlying addresses and economics. Omit `namestack_id`; the workflow passes the dispatch ID as the mixer. |
| `NAME_STACK_REGISTRATION_ETHPVARS` | Registration inputs and account-factory runtime pins. Omit `namestack_id`, `sipaFactoryAddress`, and `sipaFactoryCodeHash`; the workflow supplies them from dispatch and verified stealth output. |
| `NAME_STACK_RESOLVER_ETHPVARS` | Resolver owner and other inputs. Omit `namestack_id` and existing contract addresses and hashes; the workflow supplies them from dispatch and earlier releases. |
| `RESOLVER_AWS_REGION`, `RESOLVER_AWS_ROLE_ARN`, `RESOLVER_STATE_BUCKET` | AWS region, OIDC role, and restricted Terraform backend bucket. |
| `RESOLVER_FOUNDATION_TFVARS` | Foundation Terraform inputs including VPC CIDR, AZs, DB settings, and Valkey settings. Omit `environment` and `namestack_id`; the workflow supplies them. Keep `bootstrap_enabled` out; routine applies force it to `false`. |
| `RESOLVER_RUNTIME_TFVARS` | Runtime capacity, DNS, token set, watcher, and alarm inputs. Omit `environment`, `namestack_id`, image digest, contract addresses, and foundation state bucket; the workflow supplies them from its selected inputs and verified outputs. |
| `RESOLVER_OPERATION_EXECUTOR_ADDRESS`, `RESOLVER_BROADCASTER_ADDRESS` | Existing L1 and L2 operations contracts. |

Set `NAME_STACK_L1_RPC_URL`, `NAME_STACK_L1_DEPLOYER_PRIVATE_KEY`, and
`NAME_STACK_OWNER_PRIVATE_KEY` as GitHub environment **secrets**. AWS access
uses the OIDC role. The resolver's [`env.json`](../infra/resolver/env.json) lists
the runtime secret slots. After foundation creates their containers, supply
the circuit key, RPC URLs, and funded L2 account secret/salt to
[`seed_env_secrets.sh`](../tools/deploy/bash/shared/seed_env_secrets.sh) as environment
variables or matching `_FILE` paths, with the foundation `terraform output -json`
file and `--require-all`. This seed operation is outside the routine workflow
and Terraform state.
The workflow builds the proxy DB URL from the previously seeded `db-app`
credential after runtime Terraform creates RDS Proxy.
Fill in [`etherplan/backends/<environment>.json`](../etherplan/backends/staging.json)
before dispatch, and grant `RESOLVER_AWS_ROLE_ARN` access to its DynamoDB table,
S3 bucket, and symmetric KMS key.

The `.ethpvars` and `.tfvars` values above are supplied as multiline GitHub
environment variables. The workflow writes them to restricted runner temporary
files. Do not place private keys or passwords in them. It passes the same
Etherplan variable files to plan, schedule, apply, and verify.
Remove the old per-contract salt entries from the three `NAME_STACK_*_ETHPVARS`
values before dispatch; Etherplan 0.0.7-beta no longer declares those inputs.

## Order and checks

1. Install the pinned toolchains, prepare resolver image inputs, and build the
   three contract artifact sets.
2. Build the `linux/amd64` Docker image. Check that the
   temporary DB bootstrap host is retired and `db-app` is seeded **before**
   planning foundation; apply it with `bootstrap_enabled=false`.
3. Plan, schedule, apply, and verify stealth deposit, name registration, and
   resolver in order. The [handoff command](../tools/deploy/src/name_stack_inputs.ts)
   reads actual Etherplan output and live code hashes, and rejects different
   chain genesis, Portal, factory, or registry attachments. Publish the image
   to foundation's immutable ECR repository. Runtime Terraform
   uses the published `sha256:` digest.
4. Apply runtime Terraform, seed the proxy DB URL, and check the
   contract links and both SIPA blessings.
5. Unless `skip_start` is selected, check required secret versions, enable the
   singleton watcher through SSM, then check its health/probe and the public
   gateway `/health` endpoint. The current gateway health route is shallow;
   these checks do not prove a CCIP response or a funded sweep.

The image build generates a proof with the pinned circuit and native prover in
the `linux/amd64` container. The external CCIP and funded-deposit exercise
still requires a suitable test name and operator record. Those gates belong
before changing the registry's resolver pointer. The relayer must be running
before the funded sweep can be confirmed.

## Separate database bootstrap

The initial database role/schema migration is outside this workflow. Follow
the [resolver infrastructure runbook](../infra/resolver/README.md) to apply
foundation with `bootstrap_enabled=true`, seed `db-app` with the shared script,
run the migration via
the temporary SSM host, then apply foundation with `bootstrap_enabled=false`.
The normal workflow can then reapply foundation without reopening bootstrap
access. Its bootstrap check confirms the host is retired and the credential
has a current version; it does not replace migration verification.

## Resolver state namespace

For `environment=dev` and `namestack_id=alpha`, the deployer selects
`resolver/dev/alpha/foundation/terraform.tfstate` and
`resolver/dev/alpha/runtime/terraform.tfstate` in `RESOLVER_STATE_BUCKET`.
It passes `dev` and `alpha` into both Terraform plans, and runtime reads the
matching foundation state. Each resolver script uses a separate temporary
Terraform data directory, so local backend metadata does not cross IDs.
The same dispatch uses Etherplan workspace `dev__alpha` for stealth deposit,
name registration, and resolver. The backend helper reads the shared
`etherplan/backends/dev.json` settings, while the workspace keeps each
project's remote state and journal separate. The dispatch `namestack_id` is
the mixer in all three specs, so a second name stack derives different CREATE2
addresses. Review the remaining contract inputs before dispatch.

The workflow uploads each saved contract plan even after failure; restore the
relevant plan artifact before retrying an interrupted apply with the same
spec inputs.
