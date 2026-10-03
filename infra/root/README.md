# Oxide POC environment root

This Terraform root defines the durable AWS substrate for one Oxide POC
environment. The environment's account, region, AWS profile, root state bucket,
hosted zone, domain and chain are in `deployments/environments/<environment>.json`; `dev` is the `zkmoney-dev`
account (`537528034684`, `eu-west-2`) under `oxide.dev.zk.money`, on Sepolia. The
`chain` block (chain ID, genesis hash, Registry and its code hash, rollup version,
rollup, Inbox and Outbox) is the identity every unit of the environment deploys
against; Terraform here does not read it. The root reads
the existing public hosted zone and owns records for the domain and certificate
validation for the shared TEE wildcard.
It does not create or
delegate a hosted zone, deploy contracts, publish a manifest document, or
create GitHub roles.

This root also owns the [environment VPC](NETWORK.md) and publishes its network
IDs to SSM. Each environment has its own VPC and root state, even when two
environments use the same AWS account and Region.
The network implementation is greenfield and is not an in-place migration of
the existing VPCs.

**The original root resources were applied on 2026-09-27** in the reviewed
`zkmoney-dev` account and `eu-west-2`. The TEE host AMI builder was applied on
2026-09-28; Image Builder produced `ami-054baa8294b59c26a`, and the SSM
read-back matched. The prerequisite
`oxidepoc-tfstate-dev` bucket was created with the AWS CLI and remains outside
Terraform. There was no local-state bootstrap or migration. The bucket has
versioning, SSE-S3 default encryption,
bucket-owner enforced ownership, all four S3 public-access blocks, and a
bucket policy denying non-TLS requests. That policy limits state and lockfile
access to the current `AWSReservedSSO_AdministratorAccess` role and the account
root principal; update it before using another Terraform operator role. This
repository does not manage the bucket or its access policy.

## Resources and boundaries

| Resource | Purpose |
| --- | --- |
| `oxidepoc-tfstate-dev` (CLI prerequisite) | Root state only, at the environment's `rootStateKey`; it is outside this Terraform root. |
| Environment VPC, NAT, endpoints, subnets, and network SSM parameter | One VPC per environment, owned by that environment's root state. |
| Resolver, relayer, and TEE state buckets | Independent versioned, KMS-encrypted backends. The existing roots keep their current keys; relayer keys include environment and relayer ID. |
| Etherplan bucket, DynamoDB table, and KMS key | Immutable plans, conditional state/journal/leases, and signed-transaction encryption. The table uses Etherplan's `PK`/`SK` key schema. |
| One releases bucket and KMS key | Private, versioned EIFs, release manifests, host/proxy bundles, locks, and future public deployment manifests. |
| Service ECR repositories | One relayer and one resolver repository per environment, plus the registrar and router repositories used by TEE. |
| CloudFront, OAC, ACM, Route 53 | HTTPS delivery for `oxide.dev.zk.money` from only the releases bucket's `manifest/` prefix. The ACM certificate lives in `us-east-1`. |
| SNS topic | An alarm destination ARN for the downstream roots. A subscription is needed before notifications reach an operator. |
| Shared TEE host AMI and SSM parameter | A one-off Image Builder bake of stable host tools, published at `/oxide/<environment>/shared/tee-host/ami`. |
| Shared TEE ingress certificate and SSM parameter | A DNS-validated regional ACM certificate for the domain wildcard, published at `/oxide/<environment>/shared/tee/ingress-certificate-arn`. |
| Deployment SSM parameters | Bucket names, KMS ARN, ECR URLs, and alarm topic ARN at `/oxide/<environment>/deploy/<NAME>`. Terraform updates them during root apply. |

The five Terraform-managed S3 buckets block public access, enforce TLS, use
bucket-owner object ownership, retain versions, and default to SSE-KMS.
Terraform protects those buckets from destroy. The separately created root
state bucket uses SSE-S3. State roots use S3 `.tflock` objects; the Etherplan
DynamoDB table is for Etherplan's own journal and signer leases, not Terraform
locking.

The private releases bucket holds `deployments/...` records and
`artifacts/...` build outputs. CloudFront
uses `/manifest` as its S3 origin path. Thus a request for
`https://oxide.dev.zk.money/v1/dev/releases.json` maps to
`s3://<releases-bucket>/manifest/v1/dev/releases.json`. The separate manifest
publisher writes the labelled releases array and `current.json` there, or
under `bridges/` and `relayed-bridges/` for those deployment types. This root
does not create or manage any object under `manifest/`; the publisher can update it
without a later Terraform run restoring old content. The CloudFront bucket
policy permits the distribution to read `manifest/*` only, and the KMS key
policy permits its decryption.

## Downstream handoff

The shared host AMI builder is part of this root; the current AMI ID is
exposed as `tee_host_ami_id` for the TEE release handoff.

The outputs provide bucket names, KMS ARNs, the existing zone ID, ECR URLs,
the CloudFront distribution ID, and the manifest base URL. They do not make
resolver, relayer, and TEE share Terraform state.

Apply this root before a relayer or resolver foundation. Their ECR lookups use
`oxide-relayer-<environment>` and `oxide-resolver-<environment>`, respectively;
`shared_service_ecr_repositories` exposes the matching URLs.

The unit state layout remains separate:

- `infra/resolver/{foundation,runtime}` use `resolver_state_bucket` with
  `resolver/dev/<namestack_id>/{foundation,runtime}/terraform.tfstate` keys.
  Runtime reads the matching foundation outputs.
- `infra/relayer/{foundation,runtime}` use `relayer_state_bucket` with
  `relayer/dev/<relayer_id>/{foundation,runtime}/terraform.tfstate` keys.
  Runtime reads the matching foundation outputs.
- `infra/tee/{platform,services,releases}` use `tee_state_bucket` with
  `tee/dev/<fleet_id>/{platform,services,releases}/terraform.tfstate` keys.
  Services and releases read the matching platform outputs.
- `etherplan/backends/dev.json` takes the bucket, table, and symmetric KMS key
  from `etherplan_backend`. The dev Sepolia deployment policy uses 12 canonical
  block confirmations; the Terraform output leaves this chain-specific value
  as a review placeholder.
- Deployment workflows load `releases_bucket`, the three state buckets, the TEE
  ECR repositories, `alerts_topic_arn`, and `releases_kms_key_arn` from SSM.
  This root writes those SSM parameters during apply.

Each TEE services root reads the shared certificate ARN from SSM and creates
its own one-label hostname from the fleet ID, such as
`flt-v1.oxide.dev.zk.money`; the environment is in the domain, not the ID.
The wildcard does not cover the bare `oxide.dev.zk.money` hostname or names
with another label below the fleet name. The resolver gateway still needs its
own endpoint decision.

## Shared TEE host AMI

The Image Builder recipe uses an explicitly pinned AL2023 x86_64 parent, Node
24 archive and SHA256, and the shared network's private service subnet with NAT
egress. The component installs AWS CLI, Nitro CLI, `socat`,
and archive tools, then checks them in both the build and image test phases.
It does not put the EIF or release bundles into the AMI. The temporary builder
is a `t3.medium`; run an enclave launch smoke test separately on an
enclave-capable instance.

Review `tee_host_parent_ami_id`, `tee_host_node_version`,
`tee_host_node_sha256`, and `tee_host_bake_revision` before applying. Increment
`tee_host_bake_revision` whenever the parent, component, packages, or Node pin
changes: Image Builder recipes are immutable. A revision bump with the same
parent does not pick up a newer AL2023 repository. The first apply or a new
recipe version starts a bake, with a 90-minute Terraform creation timeout.
Normal applies reuse the current image.

After an apply, verify the SSM handoff using the same account and region checks
as release preparation:

```sh
TARGET_ENVIRONMENT=dev node infra/tee/resolve_host_ami.mjs
```

The SSM parameter uses `aws:ec2:image`, whose validation is asynchronous, so
read it back before starting a release. Keep previous AMIs and their snapshots
while release locks or launch templates reference them; Terraform replacing the
Image Builder image resource does not deregister the EC2 AMI.

## Local review without AWS resource changes

Run Terraform through the wrapper, which takes the state bucket, region and
profile, bucket, and key from its `deployments/environments/<environment>.json` file and sets `var.environment`:

```sh
infra/root/scripts/root_terraform.sh dev init
```

The dev deployment parameters already exist in SSM. Before the first apply
with Terraform-managed deployment parameters,
import them into this root's state after `init`:

```sh
for name in RELEASE_BUCKET RELAYER_STATE_BUCKET RESOLVER_STATE_BUCKET TEE_STATE_BUCKET \
  RELEASES_KMS_KEY_ARN TEE_REGISTRAR_ECR_REPOSITORY TEE_ROUTER_ECR_REPOSITORY \
  ALERTS_TOPIC_ARN; do
  infra/root/scripts/root_terraform.sh dev import \
    "aws_ssm_parameter.deploy[\"$name\"]" "/oxide/dev/deploy/$name"
done
```

New environments have no existing deployment parameters to import.

Then review a plan:

```sh
infra/root/scripts/root_terraform.sh dev plan
```

A plan reads the account, hosted zone, and remote state and uses an S3
`.tflock` object, but does not create managed resources. Save plan files
outside version control. Review any proposed changes before another apply.

## Deployment inputs in SSM

Deployment workflows read values from SSM Parameter Store at
`/oxide/<environment>/deploy/<NAME>`. Terraform writes the root-owned settings
in [`deploy_parameters.tf`](deploy_parameters.tf). [`env.json`](env.json) lists
only operator inputs and generated credentials for the seeder. It also tells
the loader which of those inputs are secrets, optional, or have a fallback
name. Entries are grouped under `units` by consumer. The `environment` group
holds shared inputs; `bridge`, `fleet`, `relayer`, `name-stack`, and `deployment`
hold inputs used by those units. A group does not make an entry ID-specific:
only its `stack` field changes where the seeder writes it. See the
[input ownership review](DEPLOYMENT_INPUTS.md) for each group's values and
which could move to checked-in config or be derived. The loader can read a
requested SSM setting without an `env.json` entry; if it is absent, the load
fails. The GitHub environment holds only `AWS_DEPLOYMENT_ROLE_ARN` and
`AWS_REGION`. The root's `ci_role_arn` output supplies the role ARN. Its OIDC
trust is limited to `aztec-labs-eng/poc` (including its immutable repository
ID), the matching GitHub environment, and `main`. The role has
`AdministratorAccess` because the coordinated deployment provisions IAM,
network, compute, storage, and DNS resources in the dev account. Workflows assume the role and load everything else, so the role
needs `ssm:GetParameters` on `/oxide/<environment>/deploy/*` and `kms:Decrypt`
for the SSM key.

A stack can override any input at `/oxide/<environment>/deploy/<stack-id>/<NAME>`.
Workflows set `STACK_ID` to their bridge, fleet, channel, relayer, name-stack,
or deployment ID. Unit IDs use 1-4 lowercase letters followed by `-vN`, such as
`brg-v1` or `sky-v2`, with a positive `N`, no leading zeroes, and at most 32
characters. An ID carries no environment: the environment is `TARGET_ENVIRONMENT`,
and the two together scope the parameter path, the catalog directory, the
Etherplan workspace, the Terraform state keys and the AWS resource names
(`oxide-<kind>-<environment>-<id>`, shortened with a hash suffix where an AWS
limit requires). A name resolves from the stack, then the environment, then the
same two places for its `default`; for example `NAME_STACK_OWNER` falls back to
`PORTAL_OWNER`. Fleet, relayer, and resolver jobs load shared `L1_RPC_URL`,
`AZTEC_NODE_URL`, and `AZTEC_NODE_API_KEY` and map them to the variable names
expected by their runtime secret writers. They need no separate SSM inputs for
those connections. A missing optional name stays unset, and any other missing
name fails the load.

To load inputs, export `TARGET_ENVIRONMENT` (and `STACK_ID` for a stack), then:

- `source tools/deploy/bash/shared/load_deploy_env.sh [TARGET=]NAME...` exports
  the values into the current shell. Workflow steps use it for secrets, so
  each secret reaches only the step that needs it.
- `node infra/root/scripts/load_env.mjs --github-env [TARGET=]NAME...` appends settings
  to `$GITHUB_ENV` for the rest of a job.

Both mask secrets in GitHub Actions logs and print only names and SSM paths.
Locally they work after `aws sso login --profile zkmoney-dev` with `AWS_PROFILE`
exported. `TARGET_ENVIRONMENT=dev node infra/root/scripts/with_deploy_env.mjs -- COMMAND
[ARGS...]` runs a command with the core deployment inputs and temporary
Portal-owner keystore files.

### Seeding

Run the seeder from the repository root after `corepack yarn install --immutable`:

- `node infra/root/scripts/seed_env.mjs dev` creates missing environment-wide
  parameters. It generates keys, accounts, and credentials, takes inputs from the
  process environment or their catalog value, and prints only public
  addresses. An entry with a `default` is stored only when its own value is set
  in the process environment. Missing inputs are listed at the end.
- `node infra/root/scripts/seed_env.mjs dev --stack ns-v1` creates that stack's own
  identities: the entries whose `stack` matches the ID's kind (`rly-` relayer
  signer; `ns-` resolver circuit key, watcher account, and database
  credential; `flt-` registrar signer and operator account). Without them, a
  stack uses the environment's shared copy if one exists. Stacks that are live
  at the same time must not share a signing account. For a custom ID such as
  `sky-v2`, pass its kind explicitly, for example `--stack sky-v2 --kind name-stack`.
- `--rotate NAME` replaces the entry holding that name at the chosen level.

Fund the printed addresses. Deploy and fund the watcher account before
provisioning a name stack. The Portal owner keystore and its password are one
entry (`PORTAL_OWNER_KEYSTORE_JSON` and `PORTAL_OWNER_KEYSTORE_PASSWORD`); SSM writes its two parameters sequentially, so
check both if an owner rotation is interrupted. Rotation changes generated
addresses and can invalidate a deployment's existing owner or deployer
assumptions.

Terraform-owned deployment settings are not in `env.json`; applying the root
writes them to SSM.

## Setting up a new environment

1. Add `deployments/environments/<env>.json` with the account ID, region, AWS profile, root state
   bucket, unique root state key (for example,
   `oxide/root/<env>/terraform.tfstate`), hosted zone ID, domain, and chain.
2. Add the environment's `/16` VPC CIDR and two AZs to `network_config.tf`.
3. Create the root state bucket by hand, as was done for `dev`.
4. Run `infra/root/scripts/root_terraform.sh <env> init`, `plan`, and `apply`
   for that environment.
5. Run `node infra/root/scripts/seed_env.mjs <env>` for the remaining inputs.
6. Add an `etherplan/backends/<env>.json` from the `etherplan_backend` output.
7. Create the GitHub environment with `AWS_DEPLOYMENT_ROLE_ARN` from `ci_role_arn`
   and `AWS_REGION` from `deployments/environments/<env>.json`; every workflow
   then runs against it by name.

The stacks' own Secrets Manager secrets, listed in
`infra/{relayer,resolver,tee}/env.json`, are never seeded by hand. Each deploy
job loads their inputs from here and writes them with
`tools/deploy/bash/shared/seed_secrets.sh`.
