# Protocol bootstrap

This tree owns durable, version-independent protocol infrastructure. Applies require an SSO
administrator; CI only plans.

## Stacks

| Stack          | Owns                                               |
| -------------- | -------------------------------------------------- |
| `10-core`      | Deploy role, permissions boundary, core SSM        |
| `20-platform`  | ECR, manifest site, secret slots, budget           |
| `20-tee-fleet` | Fleet networking, IAM, ECS, WAF, storage           |
| `20-tee-ami`   | Image Builder host AMI                             |
| `30-access`    | Protocol deploy-role grants                        |
| `30-keys`      | Protocol signing keys; excluded from destroy waves |

[`../deploy.yaml`](../deploy.yaml) defines apply and destroy waves. Each stack uses
`oxide-infra/<env>/<stack>.tfstate` in the shared state bucket with S3 lockfiles.

Stacks publish handles under `/oxide/<env>/shared/*`. Resolver and relayer handles use their own
prefixes. Roots consume SSM handles or AWS data sources, never another Terraform state.

## Apply

Requirements: AdministratorAccess session, Terraform 1.15.x, `yq`, GitHub Actions OIDC provider,
and a matching environment in `infra/protocol/deploy.yaml`.

```bash
export AWS_PROFILE=oxide
./oxide state provision --env dev
./oxide protocol bootstrap --env dev
```

Tune concurrent Terraform work when needed:

```bash
TF_PARALLELISM=8 TF_STATE_CONCURRENCY=4 ./oxide protocol bootstrap --env dev
```

Operate one stack directly:

```bash
DEPLOYABLE=protocol deploy/util/terraform-stack.sh plan 20-platform
DEPLOYABLE=protocol deploy/util/terraform-stack.sh apply 20-platform
```

## Destroy

Destroy is allowed only when the manifest marks the environment `ephemeral: true`.

```bash
export AWS_PROFILE=oxide
./oxide protocol bootstrap destroy --env dev
```

The state bucket and signing keys remain. Ephemeral roots may delete data without recovery waits or
final snapshots. KMS deletion retains AWS’s waiting period. Owned local EC2 keys are renamed with a
`.destroyed.<timestamp>` suffix.

Terraform creates secret slots, not operator material. Seed secrets and the initial manifest after a
fresh bootstrap. Runtime deploys own version-scoped SSM values.
