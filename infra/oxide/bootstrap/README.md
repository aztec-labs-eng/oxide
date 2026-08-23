# Split Terraform bootstrap

The durable, version-independent Oxide infrastructure is split into eight
independently locked Terraform states. Applies remain a hand-run SSO Admin
operation; CI is plan-only.

The order they are applied in, and which of them share a wave, is
[`waves.json`](waves.json) — read by `deploy/bootstrap.sh` and by
`deploy/util/terraform-stack.sh`, so the wave order and the set of addressable
roots cannot disagree. The graph below is what that file encodes.

This is the protocol's bootstrap. The resolver and account-service have their
own, in `infra/resolver/bootstrap`, with their own CMK, deploy role, ECR, VPC and
state — see its README for the order the two trees are brought up in.

## Dependency graph

```text
00-backend
    |
10-core
    |
    +--------------+---------------+
    |              |               |
20-platform   20-tee-fleet    20-tee-ami
    +--------------+---------------+
                   |
           +-------+-------+-------+
           |               |       |
    30-observability   30-access  30-keys
```

The three `20-*` roots apply concurrently. The Image Builder operation, which
can block for roughly 20 minutes, therefore no longer holds the platform or
fleet state locks. The three `30-*` roots are planned only after
all producer states have applied.

Each root uses its own backend key:

```text
oxide-infra/<env>/<stack>.tfstate
```

All roots share the account's `oxide-infra-tfstate-<account-id>` bucket and use
S3-native lockfiles. The wrapper creates the bucket if absent before Terraform
initializes, enables versioning and SSE-S3 encryption, enforces bucket-owner
ownership, and blocks all public access.

## State ownership

- `00-backend`: plan-only CI role and backend access identity.
- `10-core`: the account CMK, deploy role shell and permissions boundary, core SSM.
- `20-platform`: ECR, the env manifest site, its named resolver-publisher policy, the protocol secret
  slots and the account budget.
- `20-tee-fleet`: TEE host identity, networking, fleet IAM/ECS/WAF/storage.
- `20-tee-ami`: the independently rebuildable Image Builder AMI.
- `30-observability`: private OTel collector for the protocol's hosts.
- `30-keys`: the protocol's signing keys under KMS custody. Applied with the env, never destroyed with it.
- `30-access`: resource-specific inline policies attached to the deploy role. Protocol-only since
  the access split: it names the protocol's four SSM spaces, its five secrets, its four tee
  repositories and its own state prefix, and reads exactly one resolver handle — the
  `AccountRegistry` a version's `Pool` binds to. The resolver and the relayer grant their own roles
  in their own trees.

Producer roots publish generated handles beneath `/oxide/<env>/shared/*`. The resolver
and the relayer publish theirs beneath `/oxide/<env>/resolver/*` and `/oxide/<env>/relayer/*`.
Serial consumers read those handles with `aws_ssm_parameter`; stable resources
such as KMS aliases and IAM roles are discovered through native AWS data
sources. No root reads another Terraform state.

## Apply

Prerequisites are an AdministratorAccess SSO session, Terraform 1.15.x, the
account's GitHub Actions OIDC provider, and an environment file under
`envs/`.

```bash
export AWS_PROFILE=oxide
export ENV_NAME=dev
deploy/bootstrap.sh
```

The environment coordinator first runs `bootstrap --state-only` to create and harden the shared state
bucket, then starts the three bootstrap trees together. Each standalone tree invocation still verifies
the bucket and can create it itself; concurrent manual invocations accept a failed create only when a
second existence check proves another caller won the race. The tree runner then plans and confirms one
wave at a time and applies independent roots concurrently. Defaults can be tuned while preserving an
aggregate concurrency budget:

```bash
TF_PARALLELISM=8 TF_STATE_CONCURRENCY=4 deploy/bootstrap.sh
```

To operate one state directly:

```bash
deploy/util/terraform-stack.sh plan 20-platform
deploy/util/terraform-stack.sh apply 20-platform
```

## Destroying a disposable environment

Automated destruction is intentionally limited to environment files containing
`ephemeral = true`. **No committed env sets it**, in this tree or the other two —
so as things stand `destroy` refuses every environment, and that is the intended
state: `dev`, `staging` and `prod` are all meant to be durable. Setting it is how
you declare an env disposable, and the flag is the only thing standing between a
mistyped `ENV_NAME` and a real teardown.

It plans and destroys the dependency waves in reverse order so every consumer can
still resolve its producer data sources:

```bash
export AWS_PROFILE=oxide
export ENV_NAME=dev
deploy/bootstrap.sh destroy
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
seed the env secrets and initial manifest object out of band after a
fresh bootstrap. Runtime deploys retain ownership of version-scoped SSM values;
Terraform must not manage those values or it will fight the deploy workflow.

The plan workflow uses one matrix per dependency wave, joined with `needs` in
the same `00 -> 10 -> 20 -> 30` order as the local coordinator. Wave 20 runs up
to four Linux jobs concurrently. Plans use `-refresh=false` and `-lock=false`
under `oxide-ci-readonly`; CI never applies.
