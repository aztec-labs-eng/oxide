# Log forwarder

Per-env root for [modules/log-forwarder](../modules/log-forwarder/), a Lambda that sends CloudWatch logs to the env collector. Deploys only when the env profile sets `globalOtelEndpoint`.

It publishes the function ARN to `<ssmRoot>/<env>/shared/otel/log-forwarder-arn`. Units subscribe the log groups they own to it. This root subscribes the L1 observer log group.

## Run

Build the deployer first (`corepack yarn deploy:build`). The workflow `log-forwarder-deploy.yml` runs the same script.

```sh
export TARGET_ENVIRONMENT=<env>
deployer/bash/log_forwarder/apply_log_forwarder.sh <dir> plan
deployer/bash/log_forwarder/apply_log_forwarder.sh <dir> apply [FLEET_ID...]
```

`apply` applies the saved plan, then the TEE platform root of each fleet, only when that plan changes nothing but `log_forwarder_arn`.

## Apply order

New env: `infra/root`, this root, then the units.

Env with units: run the script with each TEE fleet, then apply again the roots that own log groups. Each plan must add only subscription filters.

| Root | Apply with |
|---|---|
| `infra/tee/services` | `apply_tee.sh services <fleet> <dir> plan 1`, then `apply-plan 1` (count 0 stops the registrar) |
| `infra/tee/releases` | `apply_tee.sh releases <fleet> <dir> plan`, then `apply-plan` (do not replace the host pool) |
| `infra/resolver/foundation` | `resolver-provision.yml`, stage `foundation` |
| `infra/relayer/foundation` | `relayer-deploy.yml` |

## Check

`aws logs describe-subscription-filters --log-group-name <log-group>` shows `oxide-log-forwarder`, and Grafana shows logs with `deployment.environment.name=<env>`.
