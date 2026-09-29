# Observer

One Terraform root per deployment env. It deploys the observer Lambda (`yarn-project/observer`), its 5-minute EventBridge schedule and the permission that lets the schedule invoke it. The bootstrap module `infra/modules/observer` owns the substrate: the execution role, the security group, the log group, the state parameter and the dashboard.

`deploy/observer --env <env>` applies this root. The rollout does not, so a deploy of the observer never slows down or stops a rollout.

## Run

```sh
deploy/observer --env staging
```

Options: `--profile <aws profile>` (default `oxide-<env>`), `--yes` (no pause). The command:

1. Checks that the profile selects the account in `infra/bootstrap/deployment-envs/<env>.tfvars`.
2. Builds the observer image from the current sources with `deploy/fleet-stage.sh`. It pushes the image to the `oxide-l1-observer` ECR repository with the tag `inputs-<hash>` only when that tag is missing.
3. Plans this root, prints the plan and waits for `y` before it applies it. It stops if the plan has no changes.

Run it in these cases:

- In a new deployment env, after its first rollout.
- After a change to the observer sources.
- After a rollout that changes the manifest schema or the portal or registry events. The observer reads both.

## Inputs

- `account_id` and `deployment_env`.
- `image`: the observer image as a digest reference. The Lambda reports the first 12 hex characters of the digest as its `service.version`.
- `withdrawal_lookback_blocks` (default 20000) and `withdrawal_stuck_after_seconds` (default 7200): the bounds of the unclaimed withdrawal check, passed to the Lambda as environment variables.
- `sipa_stuck_after_seconds` (default 3600) and `sipa_row_ttl_seconds` (default 1209600): the bounds of the unswept SIPA check, passed to the Lambda as environment variables.
- `adopt_existing`: true when the Lambda function `oxide-l1-observer-<env>` is in the account. `deploy/observer` sets it from `aws lambda get-function`. The function is in the account in two cases:
  - A deploy outside this root created it, so this state does not have it. The import blocks put the function, its schedule, the schedule target and the invoke permission into this state. The plan shows the 4 imports and no create.
  - An earlier `deploy/observer` created it. Terraform skips an import whose target is already in state, so the flag has no effect.

  In a deployment env that has no function, the flag is false and the plan creates the 4 resources.

The runtime names keep the `l1-observer` prefix: the Lambda `oxide-l1-observer-<env>`, its role and log group, the ECR repository `oxide-l1-observer`, the SSM handles under `shared/l1-observer/`, the dashboard, the alarm names, and the `oxide.l1_observer.*` metrics. Only the code, the module, and the Lambda environment variables use `observer`.

The root reads the other values from `/oxide/<env>/shared/`: the `l1-observer/*` handles, `kms-key-arn`, `deployment-env-manifest-url` and `otel/collector-endpoint`. It passes the Lambda the prefix of the per-label runtime documents, `/oxide/<env>/versions`, which name the Aztec node and API key of each label. The bootstrap module grants the execution role the reads of both. The `l1-observer/state-bucket` handle names the S3 bucket the bootstrap module creates for the SIPA sweep rows, so apply the bootstrap before this root.

The Lambda runs with 1024 MB and a 120-second timeout.

## State

`s3://oxide-infra-tfstate-<account-id>/oxide-infra/<env>/observer/terraform.tfstate`, with the S3 lockfile beside it.

The Lambda keeps its own runtime state outside Terraform: the L1 event cursor in the SSM parameter `/oxide/<env>/runtime/l1-observer/state`, and the SIPA sweep rows at `observer/sipa-sweeps.json` in the bucket `oxide-l1-observer-state-<env>-<account-id>`. Delete the object to reset the sweep check; the next run starts at the proven L2 tip.
