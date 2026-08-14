# Split Terraform bootstrap

The durable, version-independent Oxide infrastructure is split into eight
independently locked Terraform states. Applies remain a hand-run SSO Admin
operation; CI is plan-only.

## Dependency graph

```text
00-backend
    |
10-core
    |
    +--------------+---------------+--------------+
    |              |               |              |
20-platform   20-tee-fleet    20-tee-ami    20-resolver
    +--------------+-------+-------+--------------+
                           |
                  +--------+--------+
                  |                 |
          30-observability      30-access
```

The four `20-*` roots apply concurrently. The Image Builder operation, which
can block for roughly 20 minutes, therefore no longer holds the platform,
resolver, or fleet state locks. The two `30-*` consumers are planned only after
all producer states have applied.

Each root uses its own backend key:

```text
oxide-infra/<deployment-env>/<stack>.tfstate
```

All roots share the account's `oxide-infra-tfstate-<account-id>` bucket and use
S3-native lockfiles. The wrapper creates the bucket if absent before Terraform
initializes, enables versioning and SSE-S3 encryption, enforces bucket-owner
ownership, and blocks all public access.

## State ownership

- `00-backend`: plan-only CI role and backend access identity.
- `10-core`: app KMS key, deploy role shell and permissions boundary, core SSM.
- `20-platform`: ECR, static sites, general secret slots, service/relayer hosts.
- `20-tee-fleet`: TEE host identity, networking, fleet IAM/ECS/WAF/storage.
- `20-tee-ami`: the independently rebuildable Image Builder AMI.
- `20-resolver`: resolver VPC, gateway, RDS Proxy/Postgres and ElastiCache.
- `30-observability`: private OTel collector and cross-VPC discovery.
- `30-access`: resource-specific inline policies attached to the deploy role.

Producer roots publish generated handles beneath `/oxide/<env>/shared/*`.
Serial consumers read those handles with `aws_ssm_parameter`; stable resources
such as KMS aliases and IAM roles are discovered through native AWS data
sources. No root reads another Terraform state.

## Apply

Prerequisites are an AdministratorAccess SSO session, Terraform 1.15.x, the
account's GitHub Actions OIDC provider, and an environment file under
`deployment-envs/`.

```bash
export AWS_PROFILE=oxide
export DEPLOYMENT_ENV_NAME=dev
infra/scripts/bootstrap.sh
```

The runner verifies the account, creates and hardens the state bucket if it does
not exist, then plans and confirms one wave at a time and applies independent
roots concurrently. Defaults can be tuned while preserving an aggregate
concurrency budget:

```bash
TF_PARALLELISM=8 TF_STATE_CONCURRENCY=4 infra/scripts/bootstrap.sh
```

To operate one state directly:

```bash
infra/scripts/terraform-stack.sh plan 20-resolver
infra/scripts/terraform-stack.sh apply 20-resolver
```

## Destroying a disposable environment

Automated destruction is intentionally limited to environment files containing
`ephemeral = true`. It plans and destroys the dependency waves in reverse order
so every consumer can still resolve its producer data sources:

```bash
export AWS_PROFILE=oxide
export DEPLOYMENT_ENV_NAME=sandbox
infra/scripts/bootstrap.sh destroy
```

The state bucket is retained. Ephemeral environments delete versioned site/EIF
objects, ECR images, secrets without a recovery wait, and the resolver database
without a final snapshot. KMS deletion is scheduled with AWS's minimum seven-day
waiting period. An EC2 key pair created by the bootstrap is tagged as owned and
deleted; its local PEM is renamed with a `.destroyed.<timestamp>` suffix.

Every root, including `00-backend`, starts directly on S3. The state bucket is
intentionally outside Terraform because it must predate every Terraform state
and must survive the destruction of all roots. This layout assumes clean,
disposable environments and contains no historical `moved` blocks or state
migration machinery.

## Runtime-owned values

Terraform creates secret metadata but not operator key material. Continue to
seed the deployment-env secrets and initial manifest object out of band after a
fresh bootstrap. Runtime deploys retain ownership of version-scoped SSM values;
Terraform must not manage those values or it will fight the deploy workflow.

The plan workflow uses one matrix per dependency wave, joined with `needs` in
the same `00 -> 10 -> 20 -> 30` order as the local coordinator. Wave 20 runs up
to four Linux jobs concurrently. Plans use `-refresh=false` and `-lock=false`
under `oxide-ci-readonly`; CI never applies.
