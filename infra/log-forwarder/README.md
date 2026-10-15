# Log forwarder

One Terraform root per deployment env. It deploys the env's log forwarder ([modules/log-forwarder](../modules/log-forwarder/)), a Lambda that copies CloudWatch log batches to the env's OTel collector. The collector sends them to the global Aztec collector behind Grafana.

The root has its own state, so you can move or remove it without a change to the `infra/root` state.

## Switch

The root deploys the forwarder only when the environment profile sets `globalOtelEndpoint`. The same field turns on the logs pipeline of the collector in `infra/root`. When the field is not set, the root deploys nothing and removes a forwarder that it deployed before.

## Subscriptions

The root publishes the function ARN in `<ssmRoot>/<env>/shared/otel/log-forwarder-arn`. Each unit reads it and adds a subscription filter to each log group that it owns:

- `infra/tee/services`: router and registrar.
- `infra/tee/releases`: the host of each pool.
- `infra/relayer/foundation`: the relayer.
- `infra/resolver/foundation`: gateway, authorizer, watcher, bootstrap and API.

This root subscribes the L1 observer log group, because `infra/root` creates it. When the parameter is not there, the units add no subscriptions.

## Order

1. `infra/root`: the collector and its `otel/collector-logs-endpoint` parameter.
2. This root.
3. The units. Apply `infra/tee/platform` before `infra/tee/services` and `infra/tee/releases`, because they read the ARN from its outputs.

## Run

```sh
env=dev
profile=environments/profiles/$env.json
cd infra/log-forwarder
terraform init \
  -backend-config="bucket=$(jq -er .rootStateBucket ../../$profile)" \
  -backend-config="region=$(jq -er .region ../../$profile)" \
  -backend-config="key=oxide/$env/log-forwarder/terraform.tfstate"
terraform apply -var environment=$env
```

## State

`s3://<rootStateBucket>/oxide/<env>/log-forwarder/terraform.tfstate`, with the S3 lockfile beside it. The key includes the env, so two envs in one account and one bucket have different states.
