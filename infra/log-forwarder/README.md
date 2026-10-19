# Log forwarder

Per-env root for [modules/log-forwarder](../modules/log-forwarder/), a Lambda that sends CloudWatch logs to the env collector. Deploys only when the env profile sets `globalOtelEndpoint`.

It publishes the function ARN to `<ssmRoot>/<env>/shared/otel/log-forwarder-arn`. Units subscribe the log groups they own to it. This root subscribes the L1 observer log group.

Apply order: `infra/root`, this root, `infra/tee/platform`, then the units. The `Deploy Oxide` workflow applies this root before the fleet and the resolver, with `deployer/bash/log-forwarder/apply_log_forwarder.sh`. To apply it by hand:

```sh
env=dev; p=../../environments/profiles/$env.json
terraform init -backend-config="bucket=$(jq -er .rootStateBucket $p)" -backend-config="region=$(jq -er .region $p)" -backend-config="key=oxide/$env/log-forwarder/terraform.tfstate"
terraform apply -var environment=$env
```
