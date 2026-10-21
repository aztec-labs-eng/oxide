# L1 observer

One Terraform root per deployment env. It deploys the L1 observer Lambda (`yarn-project/l1-observer`), its 5-minute EventBridge schedule and the permission that lets the schedule invoke it. The module `infra/modules/l1-observer`, which `infra/root` calls, owns the substrate: the execution role, the security group, the log group, the state parameter and the dashboard.

The workflow `l1-observer-deploy.yml` applies this root. The deployment workflows do not, so a deploy of the observer never slows down or stops a deployment.

## Run

```sh
gh workflow run l1-observer-deploy.yml -f environment=<env>
```

The workflow runs `deployer/bash/observer/deploy_observer.sh`, which:

1. Checks that the AWS credentials select the account in `environments/profiles/<env>.json`.
2. Builds the observer image from the current sources with `yarn-project/l1-observer/Dockerfile`. It pushes the image to the `oxide-l1-observer-<env>` ECR repository with the tag `git-<commit>` only when that tag is missing.
3. Plans this root and applies the plan. It stops if the plan has no changes.

Run it in these cases:

- In a new environment, after its first deployment publishes the manifest.
- After a change to the observer sources.
- After a deployment that changes the manifest schema or the portal or registry events. The observer reads both.

## Inputs

- `account_id` and `deployment_env`.
- `ssm_root`: the `ssmRoot` of the environment profile.
- `manifest_url`: the public deployment manifest, `https://<domain>/v<major>/<env>/releases.json`. The workflow takes `<major>` from the GitHub variable `OXIDE_MAJOR_VERSION` (default 1).
- `image`: the observer image as a digest reference. The Lambda reports the first 12 hex characters of the digest as its `service.version`.
- `withdrawal_lookback_blocks` (default 20000) and `withdrawal_stuck_after_seconds` (default 7200): the bounds of the unclaimed withdrawal check, passed to the Lambda as environment variables.
- `sipa_stuck_after_seconds` (default 3600) and `sipa_row_ttl_seconds` (default 1209600): the bounds of the unswept SIPA check, passed to the Lambda as environment variables.
- `withdrawal_relayer_tip` and `refund_relayer_tip` (default 0): the relayer tips, in base units of the default token of each label, of the relayer break-even metric. One value applies to all labels, passed to the Lambda as environment variables.
- `adopt_existing`: true when the Lambda function `oxide-l1-observer-<env>` is in the account. The workflow sets it from `aws lambda get-function`. The function is in the account in two cases:
  - A deploy outside this root created it, so this state does not have it. The import blocks put the function, its schedule, the schedule target and the invoke permission into this state. The plan shows the 4 imports and no create.
  - An earlier run of the workflow created it. Terraform skips an import whose target is already in state, so the flag has no effect.

  In a deployment env that has no function, the flag is false and the plan creates the 4 resources.

The Lambda reads its L1 RPC from `oxide/<env>/shared/l1-metrics-rpc-url`. Seed that secret (`L1_METRICS_RPC_URL`) before the first apply. The relayer, the resolver, and enclave registration keep `l1-rpc-url`.

The root reads the other values from `<ssmRoot>/<env>/shared/`: the `l1-observer/*` handles, which include `kms-key-arn`, and `otel/collector-endpoint`. It passes the Lambda the prefix of the deployment parameters, `<ssmRoot>/<env>/deploy`, which hold the Aztec node URL of each rollup, and the secret `oxide/<env>/shared/aztec-node-api-key`. The module grants the execution role the reads of both. The `l1-observer/state-bucket` handle names the S3 bucket the module creates for the SIPA sweep rows and the tracked operation rows, so apply `infra/root` before this root.

The Lambda runs with 1024 MB and a 120-second timeout.

## State

`s3://<rootStateBucket>/oxide/<env>/observer/terraform.tfstate`, with the S3 lockfile beside it. `rootStateBucket` is in the environment profile.

The Lambda keeps its own runtime state outside Terraform: the L1 event cursor in the SSM parameter `<ssmRoot>/<env>/runtime/l1-observer/state`, the SIPA sweep rows at `l1-observer/sipa-sweeps.json`, and the swap and bridge escrow rows and the migration refund rows at `l1-observer/tracked-operations.json`, both in the bucket `oxide-l1-observer-state-<env>-<account-id>`. Delete an object to reset its check. The next SIPA sweep run starts at the proven L2 tip, and the next escrow run starts a lookback below it.
