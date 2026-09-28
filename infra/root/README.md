# Oxide POC dev account root

This Terraform root defines the durable AWS substrate for Oxide POC in the
`zkmoney-dev` account (`537528034684`, `eu-west-2`). It reads the existing
public `dev.zk.money` hosted zone and owns records for
`oxide.dev.zk.money` and certificate validation for the shared TEE wildcard.
It does not create or
delegate a hosted zone, deploy contracts, publish a manifest document, or
create GitHub roles.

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
| `oxidepoc-tfstate-dev` (CLI prerequisite) | Root state only, at `oxide/root/terraform.tfstate`; it is outside this Terraform root. |
| Resolver, relayer, and TEE state buckets | Independent versioned, KMS-encrypted backends. The existing roots keep their current keys; relayer keys include environment and relayer ID. |
| Etherplan bucket, DynamoDB table, and KMS key | Immutable plans, conditional state/journal/leases, and signed-transaction encryption. The table uses Etherplan's `PK`/`SK` key schema. |
| One releases bucket and KMS key | Private, versioned EIFs, release manifests, host/proxy bundles, locks, and future public deployment manifests. |
| Registrar/router ECR repositories | The two TEE service images published by the current release workflow. Resolver and relayer foundations create their own repositories. |
| CloudFront, OAC, ACM, Route 53 | HTTPS delivery for `oxide.dev.zk.money` from only the releases bucket's `manifest/` prefix. The ACM certificate lives in `us-east-1`. |
| SNS topic | An alarm destination ARN for the downstream roots. A subscription is needed before notifications reach an operator. |
| Shared TEE host AMI and SSM parameter | A one-off Image Builder bake of stable host tools, published at `/oxide/dev/shared/tee-host/ami`. |
| Shared TEE ingress certificate and SSM parameter | A DNS-validated eu-west-2 ACM certificate for `*.oxide.dev.zk.money`, published at `/oxide/dev/shared/tee/ingress-certificate-arn`. |

The five Terraform-managed S3 buckets block public access, enforce TLS, use
bucket-owner object ownership, retain versions, and default to SSE-KMS.
Terraform protects those buckets from destroy. The separately created root
state bucket uses SSE-S3. State roots use S3 `.tflock` objects; the Etherplan
DynamoDB table is for Etherplan's own journal and signer leases, not Terraform
locking.

The private releases bucket holds `deployments/...` records and
`artifacts/...` build outputs. CloudFront
uses `/manifest` as its S3 origin path. Thus a future request for
`https://oxide.dev.zk.money/dev/v5/<chosen-name>` maps to
`s3://<releases-bucket>/manifest/dev/v5/<chosen-name>`. The final public path
and document schema are deployment-publisher decisions. This root does not
create or manage any object under `manifest/`; the publisher can update it
without a later Terraform run restoring old content. The CloudFront bucket
policy permits the distribution to read `manifest/*` only, and the KMS key
policy permits its decryption.

## Downstream handoff

The shared host AMI build and its handoff to TEE release locks are described in
[the TEE host AMI guide](../../docs/tee-host-ami.md). The builder is part of
this root; the current AMI ID is also exposed as `tee_host_ami_id`.

The outputs provide bucket names, KMS ARNs, the existing zone ID, ECR URLs,
the CloudFront distribution ID, and the manifest base URL. They do not make
resolver, relayer, and TEE share Terraform state:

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
- `ENCLAVE_RELEASE_BUCKET` uses `releases_bucket`. TEE services also need
  `releases_kms_key_arn` for access
  to reviewed release objects.

Each TEE services root reads the shared certificate ARN from SSM and creates
its own one-label hostname, such as `flt-dev-cust-003.oxide.dev.zk.money`.
The wildcard does not cover the bare `oxide.dev.zk.money` hostname or names
with another label below the fleet name. The resolver gateway still needs its
own endpoint decision.

## Shared TEE host AMI

The Image Builder recipe uses an explicitly pinned AL2023 x86_64 parent, Node
24 archive and SHA256, and the public default-VPC build subnet selected by
`tee_host_build_subnet_id`. The component installs AWS CLI, Nitro CLI, `socat`,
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
AWS_PROFILE=zkmoney-dev node infra/tee/resolve_host_ami.mjs
```

The SSM parameter uses `aws:ec2:image`, whose validation is asynchronous, so
read it back before starting a release. Keep previous AMIs and their snapshots
while release locks or launch templates reference them; Terraform replacing the
Image Builder image resource does not deregister the EC2 AMI.

## Local review without AWS resource changes

Initialize the checked-in S3 backend with `AWS_PROFILE=zkmoney-dev terraform
init`, then run `terraform plan`. A plan reads the account, hosted zone, and
remote state and uses an S3 `.tflock` object, but does not create managed
resources. Save plan files outside version control. Review any proposed changes
before another apply.

## Deployment inputs in SSM

`env.json` is a tracked manifest for the account-wide `/oxide/dev/deploy/`
parameters. It contains generation rules, the Aztec node URL and its public API
key, and an L1 RPC URL placeholder; it never contains private keys. Run
`node infra/root/seed_env.mjs` from the repository root after
`aws sso login --profile zkmoney-dev` and `corepack yarn install --immutable`. The seeder checks the AWS
account ID, creates missing SSM `SecureString` parameters, and prints only the
new public deployer addresses. Existing parameters are skipped.

To replace one entry, use `node infra/root/seed_env.mjs --rotate l1-deployer`
with the intended AWS profile. The Portal owner keystore and its password are
one logical entry (`portal-owner`); SSM writes its two parameters sequentially,
so check both if an owner rotation is interrupted. For the L1 RPC URL, set
`CORE_L1_RPC_URL` in the process environment and rotate `l1-rpc`. The Aztec URL
and API key are literal manifest values; rotate `aztec-node` or
`aztec-node-api-key` after changing them. Rotation changes generated addresses and can
invalidate a deployment's existing owner or deployer assumptions.

`AWS_PROFILE=zkmoney-dev node infra/root/with_deploy_env.mjs -- COMMAND
[ARGS...]` checks the account, loads these parameters with decryption, rejects
placeholder URLs, and runs a local command with the core deployment environment
variables and temporary Portal-owner keystore files. This local path needs no
GitHub role.
