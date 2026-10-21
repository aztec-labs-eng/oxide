# Probes

One Terraform root per deployment env. It runs each probe of `yarn-project/probes` as an EventBridge-scheduled ECS Fargate task, and sets a failure alarm and a missing-data alarm for each probe on the env's alerts topic. Add a probe to `local.probes` in `main.tf`.

## Run

```sh
gh workflow run probes-deploy.yml -f environment=<env>
```

The workflow runs `deployer/bash/probes/deploy_probes.sh`. It builds the image with `yarn-project/probes/Dockerfile`, pushes it to `oxide-probes-<env>` (from `infra/root`) with the tag `git-<commit>` when that tag is missing, then plans and applies this root.

Before the first apply, apply `infra/root`. Before the refund dry run can start, seed the secret `oxide/<env>/probes/refund-dry-run-account` (see `yarn-project/probes/README.md`). Until someone seeds it, a new env pages `probe_missing` 13 h after the apply. The ClaimFPC-sponsored probes are off by default (see `yarn-project/probes/README.md`). The task also reads `oxide/<env>/shared/l1-metrics-rpc-url` and `oxide/<env>/shared/aztec-node-api-key`.

## State

`s3://<rootStateBucket>/oxide/<env>/probes/terraform.tfstate`, with the S3 lockfile beside it.
