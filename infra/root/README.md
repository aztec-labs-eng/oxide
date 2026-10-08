# Oxide POC environment root

This Terraform root defines the durable AWS substrate for one Oxide POC
environment. The environment's account, region, AWS profile, root state bucket,
hosted zone, domain, `ssmRoot`, `catalogPrefix`, and chain are in `environments/profiles/<environment>.json`; `dev` is the `zkmoney-dev`
account (`537528034684`, `eu-west-2`) under `oxide.dev.zk.money`, on Sepolia. The
`chain` block (chain ID, genesis hash, and the Aztec Registry and its code hash)
is the L1 every unit of the environment deploys against; Terraform here does not
read it. Each bridge seed chooses its L2 by rollup version, and units that work
together (a bridge, its channel and resolver operator) must share it. A relayer
selects one L2 from a pinned public entry. The root reads the existing public
hosted zone and owns records for the domain and certificate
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
| Shared deployment secrets and KMS key | Secrets Manager containers at `oxide/<environment>/shared/<name>`; the seeder writes values after root apply. |
| Operations funder (`operations-funder` secret) | A key holding ETH and the L1 fee asset. The pipeline tops up the keys it creates for a unit from it: a fleet's registrar L1 key and L2 operator account, a relayer's L1 key, and a resolver watcher's L2 account. Fund its address (printed when the seeder creates it) and keep it funded; nothing else needs funding by hand. |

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
publisher writes `releases.json` with `schemaVersion: "4"` and a `deployments`
array. Bridge entries use `v1/dev/bridges/{releases,current}.json`; full entries
use `v1/dev/namesystems/{releases,current}.json`. Those category releases have
`vX.Y.Z` labels. A bridge with a channel or a full entry also appears in the
environment's `v1/dev/releases.json` under its deployment ID, for relayers.
Nothing writes `v1/dev/current.json`. The path's major version is supplied by
`OXIDE_MAJOR_VERSION` (default `1`). This root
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
  `resolver/dev/<operator_id>/{foundation,runtime}/terraform.tfstate` keys.
  Runtime reads the matching foundation outputs.
- `infra/relayer/{foundation,runtime}` use `relayer_state_bucket` with
  `relayer/dev/<relayer_id>/{foundation,runtime}/terraform.tfstate` keys.
  Runtime reads the matching foundation outputs.
- `infra/tee/{platform,services,releases}` use `tee_state_bucket` with
  `tee/dev/<fleet_id>/{platform,services,releases}/terraform.tfstate` keys.
  Services and releases read the matching platform outputs.
- `etherplan/.backend/dev.json` takes the bucket, table, and symmetric KMS key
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
TARGET_ENVIRONMENT=dev corepack yarn deploy resolve_tee_host_ami
```

The SSM parameter uses `aws:ec2:image`, whose validation is asynchronous, so
read it back before starting a release. Keep previous AMIs and their snapshots
while release locks or launch templates reference them; Terraform replacing the
Image Builder image resource does not deregister the EC2 AMI.

## Local review without AWS resource changes

Run Terraform through the wrapper, which takes the state bucket, region and
profile, bucket, and key from its `environments/profiles/<environment>.json` file and sets `var.environment`:

```sh
infra/root/scripts/root_terraform.sh dev init
```

Then review a plan:

```sh
infra/root/scripts/root_terraform.sh dev plan
```

A plan reads the account, hosted zone, and remote state and uses an S3
`.tflock` object, but does not create managed resources. Save plan files
outside version control. Review any proposed changes before another apply.

## Deployment vars and secrets

The four `infra/{root,relayer,resolver,tee}/env.json` manifests share one schema.
`vars` are SSM Strings; `secrets` are Secrets Manager values. Root Terraform
writes its public deployment outputs to SSM and creates the shared secret
containers. Unit foundation or services roots create unit secret containers.
The manifests declare the producer of each value and explicit references to
shared values. See [deployment input ownership](DEPLOYMENT_INPUTS.md).

Deployment workflows set `TARGET_ENVIRONMENT` and, for unit inputs, `UNIT_ID`.
Unit IDs are lowercase DNS labels of at most 32 characters, such as `rop-v1`
or `brg-sky-v3`. Unit-scoped signing and database credentials have no environment
fallback. The name owner and its keystore explicitly default to the shared
Portal owner entries.

Build the deployment tools with `corepack yarn install --immutable` and
`corepack yarn deploy:build` before using the commands below. To load inputs,
export the environment and optional unit ID, then use either:

- `source deployer/bash/shared/load_deploy_env.sh [TARGET=]NAME...` for a
  command in the current shell.
- `corepack yarn deploy load_aws_params --github-env [TARGET=]NAME...` to append
  values to `$GITHUB_ENV`.

The loader reads SSM or Secrets Manager according to the manifest and masks
secret values in GitHub Actions logs. The GitHub environment holds the AWS
deployment role ARN; the checked-in environment facts select its Region and
account. `run_cmd_with_bridge_params` supplies bridge deployment inputs and temporary
Portal-owner keystore files for local commands.

### Seeding

After applying the root, supply required inputs (including `AZTEC_NODE_URL`
and `L1_VERIFICATION_RPC_URL`) and run `corepack yarn deploy seed_aws_params dev`
from the repository root. The seeder writes operator inputs and generated values,
retains existing values, and prints only public addresses. Supply an input
through its named environment variable or `<NAME>_FILE` for a file. It never
writes secret values to SSM. Use `--rotate NAME` only when intentionally
replacing a value; a paired identity rotates as one JSON secret version.
The seeder uses the caller's AWS credentials. For a local named profile, set
`AWS_PROFILE=zkmoney-dev` before running it; CI supplies credentials through
environment variables.

Seed unit vars before planning a unit, for example
`corepack yarn deploy seed_aws_params dev --unit rop-v1 --kind operator --vars-only`.
After the unit's foundation or services root creates its secret containers,
run the same command with `--secrets-only`. The deployment workflows do this
at their secret-seeding stages. Fund generated accounts before a service
starts signing or broadcasting. A custom unit ID such as `sky-v2` needs an
explicit `--kind`.

## Setting up a new environment

1. Add `environments/profiles/<env>.json` with the account ID, region, AWS profile, root state
   bucket, unique root state key (for example,
   `oxide/root/<env>/terraform.tfstate`), hosted zone ID, domain, `ssmRoot`
   (for example `/oxide`), `catalogPrefix` (for example `oxide-poc/<env>/`), and chain.
   An optional `ciAllowedRefs` lists the Git refs the CI role trusts and the
   refs TEE releases and PCR0 approvals may run from; it defaults to
   `["refs/heads/main"]`. A test environment can add a branch. An optional
   `allowUnprofitableRelayer: true` lets its relayers run with
   `RELAYER_ALLOW_UNPROFITABLE`; leave it out for production.
2. Add the environment's `/16` VPC CIDR and two AZs to `network_config.tf`.
3. Create the root state bucket by hand, as was done for `dev`.
4. Run `infra/root/scripts/root_terraform.sh <env> init`, `plan`, and `apply`
   for that environment.
5. Run `corepack yarn deploy seed_aws_params <env>` for the remaining inputs.
6. Add an `etherplan/.backend/<env>.json` from the `etherplan_backend` output.
7. Create the GitHub environment with `AWS_DEPLOYMENT_ROLE_ARN` from `ci_role_arn`
   and `AWS_REGION` from `environments/profiles/<env>.json`; every workflow
   then runs against it by name.

Apply each unit foundation or services root before seeding that unit's
Secrets Manager values. Unit manifests reference shared credentials directly.
