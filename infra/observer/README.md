# L1 observer

One Terraform root per deployment env. It deploys the L1 observer Lambda (`yarn-project/l1-observer`), its 5-minute EventBridge schedule and the permission that lets the schedule invoke it. The bootstrap module `infra/modules/l1-observer` owns the substrate: the execution role, the security group, the log group, the state parameter and the dashboard.

`deploy/observer --env <env>` applies this root. The rollout does not, so a deploy of the observer never slows down or stops a rollout.

## Run

```sh
deploy/observer --env staging
```

Options: `--profile <aws profile>` (default `oxide-<env>`), `--yes` (no pause). The command:

1. Checks that the profile selects the account in `infra/bootstrap/deployment-envs/<env>.tfvars`.
2. Builds the observer image from the current sources with `deploy/fleet-stage.sh`. It pushes the image to the `oxide-l1-observer` ECR repository with the tag `inputs-<hash>` only when that tag is missing.
3. Plans this root, prints the plan and waits for `y` before it applies it. It stops if the plan has no changes.

Run it after a rollout that changes the manifest schema or the portal or registry events. The observer reads both.

## Inputs

- `account_id` and `deployment_env`.
- `image`: the observer image as a digest reference. The Lambda reports the first 12 hex characters of the digest as its `service.version`.
- `adopt_existing`: `deploy/observer` sets it when the function exists. The import blocks then import a function, a schedule, a target and a permission that a deploy created outside this state. Terraform skips an import whose target is already in state, so the flag has no effect after the first apply.

The root reads the other values from `/oxide/<env>/shared/`: the `l1-observer/*` handles, `kms-key-arn`, `deployment-env-manifest-url` and `otel/collector-endpoint`.

## State

`s3://oxide-infra-tfstate-<account-id>/oxide-infra/<env>/observer/terraform.tfstate`, with the S3 lockfile beside it.
