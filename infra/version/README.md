# version

One Terraform root per `(deployment env, version)` tuple: the fleet a version's enclaves run on, and
the version's relayer host. Applied by the per-version deploy, not by hand.

## What it creates

- **Cloud Map service** `tee-<version>` inside the deployment env's shared namespace. Custom (pushed)
  health, so an enclave becomes routable only once the registrar has registered it on L1 and L2.
- **Launch template + ASG** `oxide-tee-<deployment-env>-<version>`, in the fleet's private subnets. No
  public addresses; egress via the fleet NAT. Two lifecycle hooks: `oxide-registrar` on launch
  (ABANDON after 1h) and `oxide-drain` on terminate (CONTINUE after 15m).
- **ALB + target group + listener**, same name, fronting the router.
- **Router** — a Fargate task definition and service on the deployment env's shared ECS cluster.
- **Registrar Lambda + EventBridge rule**, in-VPC, wired to the ASG's launch hook.
- **Six alarms** on the router metrics, the registrar, the ALB, the version's fee payer, and the
  capacity floor — all publishing to the deployment env's shared fleet topic.
- **The version's relayer host**, where the deployment env profile runs one.

## What it does NOT manage

- **Capacity.** The group is created at 0 and `min_size` / `desired_capacity` are in `ignore_changes`.
  04-register raises the floor only after it has approved the locally-measured PCR0 on the portal and
  renounced ownership, so no enclave can boot before its image is allow-listed. Scaling above the
  floor is a hand-run `set-desired-capacity`.
- **Version state.** `portal`, `l2-token`, `pcr0`, `verifiers`, `enclave-url` and the `fleet` block
  live in `/oxide/<deployment-env>/versions/<version>/*`, written by the deploy. Terraform managing
  them would fight the deploy role's `put-parameter`.
- **What runs on the relayer host.** The instance is Terraform's; the image and env are staged onto it
  over SSM by 06-relayer.
- **The router's log group.** `/oxide/<deployment-env>/tee-router` is shared across versions (one
  stream prefix each), so it belongs to the deployment env, not here — ECS creates it via
  `awslogs-create-group`.

## Inputs

`deployment_env_name` is the only thing this root is told about where it lives; the account and region
come from [`../envs.json`](../envs.json). Everything else is a per-deploy fact the deploy passes:

| Input | Source | Why not a default here |
| --- | --- | --- |
| `deployment_env_name` | the deploy's `--deployment-env` | — |
| `version_name` | the deploy's `--version` | — |
| `instance_type`, `max_size`, `min_capacity`, `router_count`, `drain_grace_seconds`, `deregister_settle_seconds`, `fee_juice_low_threshold`, `enable_relayer_host` | `deploy-lib/src/deployment_env_profile.ts` | The profile is the single source of truth for fleet sizing. A default here would be a second copy that drifts |
| `eif_s3_key`, `eif_sha256`, `bundle_s3_key`, `proxy_image`, `router_image`, `registrar_image` | the JSON line `deploy/fleet-stage.sh` emits | Measured per build; there is no meaningful default |

Everything else — subnets, security groups, IAM roles, the baked host AMI, the ECS cluster, the
namespace, the alarms topic — is read from `/oxide/<deployment-env>/shared/*`. The published SSM names
are the contract, so a bootstrap refactor that keeps them cannot break this root.

No input is a secret. The fleet's runtime configuration reaches instances through the boot bundle and
SSM, so nothing sensitive enters state or plan output.

## Prerequisites

`oxide-deploy` applies this root, and two grants it needs are not in `modules/deploy-role` yet. Both
are bootstrap changes, so they must land and be hand-applied in an account before either new root can
run there.

1. **State backend access.** The role's S3 grants cover the manifest and static-site buckets only, and
   its KMS grant covers the app CMK only. It also needs object read/write/delete + `ListBucket` on
   `oxide-infra-tfstate-<account-id>`, and use of `alias/oxide-infra-tfstate`. Locking needs nothing
   extra — this root uses S3 conditional writes, not the bootstrap's DynamoDB table.
2. **`cloudwatch` in the permissions boundary.** The boundary's service ceiling omits `cloudwatch`
   entirely while the fleet inline policy grants `PutMetricAlarm`/`DeleteAlarms`, so those calls are
   denied for `oxide-deploy` today — the alarms in `alarms.tf` cannot be created until the ceiling
   admits them. This is a pre-existing gap: the same denial applies to the alarms the deploy creates
   through the SDK.

## State

`s3://oxide-infra-tfstate-<account-id>/oxide-infra/<deployment-env>/versions/<version>/terraform.tfstate`,
locked with S3 conditional writes (`use_lockfile`) rather than the bootstrap's DynamoDB table — the
scoped deploy role has no `dynamodb` in its permissions boundary. One state file per version, so two
versions deploy concurrently without contending, which matches `deploy.yml`'s
`deploy-<deployment-env>-<version>` concurrency group.

## Teardown

`terraform destroy` replaces the hand-written reverse-order delete. `force_delete` on the ASG skips
the lifecycle hooks, which is correct for a teardown: the version's enclaves are being retired
wholesale, not drained one at a time. Straggler host termination, the version's SSM cleanup, and the
L2 operator reset stay in `deploy/deploy teardown`.

## Applying by hand

The deploy wrapper is the normal path. Directly:

```bash
cd version
terraform init -reconfigure \
  -backend-config="bucket=oxide-infra-tfstate-<account-id>" \
  -backend-config="key=oxide-infra/dev/versions/v4/terraform.tfstate" \
  -backend-config="region=us-east-1"
terraform plan -var deployment_env_name=dev -var version_name=v4 …
```

An `init` carrying another version's key while planning against this version's vars targets the wrong
state — pass all three backend values together, or use the wrapper.
