# Log forwarder

Per-env root for [modules/log-forwarder](../modules/log-forwarder/), a Lambda that sends CloudWatch logs to the env collector. Deploys only when the env profile sets `globalOtelEndpoint`.

It publishes the function ARN to `<ssmRoot>/<env>/shared/otel/log-forwarder-arn`. Units subscribe the log groups they own to it. This root subscribes the L1 observer log group.

## Run

`deployer/bash/log_forwarder/apply_log_forwarder.sh` plans and applies this root. The workflow `log-forwarder-deploy.yml` runs the same script, with the fleet IDs that you give it. Build the deployer CLI first (`corepack yarn deploy:build`). The script stops when the AWS credentials select an account that is not the account of the profile.

```sh
export TARGET_ENVIRONMENT=<env> AWS_PROFILE=<aws-cli-profile>
out=/tmp/log-forwarder-$TARGET_ENVIRONMENT
deployer/bash/log_forwarder/apply_log_forwarder.sh "$out" plan
# review the plan, then:
deployer/bash/log_forwarder/apply_log_forwarder.sh "$out" apply [FLEET_ID...]
```

`apply` applies the saved plan of `plan`. Then, for each `FLEET_ID`, it plans the TEE platform root of that fleet again. It applies that plan only when the plan sets the `log_forwarder_arn` output to the published ARN and changes nothing else. Name only fleets that have a published revision. The script stops at the first fleet that it cannot apply. To continue, run `plan` and `apply` again with the fleets that remain.

## Apply order

In a new env, apply `infra/root`, then this root, then the units. The first apply of each unit subscribes its log groups.

In an env with units, run the script with each TEE fleet, then apply the roots that own the log groups again. Each plan must add only subscription filters. Load the TEE settings first:

```sh
source deployer/bash/shared/load_deploy_env.sh ENCLAVE_RELEASE_BUCKET=RELEASE_BUCKET TEE_STATE_BUCKET \
  ALERTS_TOPIC_ARN RELEASES_KMS_KEY_ARN
```

CAUTION: Give the registrar count 1 to `apply_tee.sh services`. The count 0 stops the registrar of the fleet.

CAUTION: Do not apply a releases plan that replaces the host pool.

| Root | Log groups | Plan, then apply |
|---|---|---|
| `infra/tee/services` | router, registrar | `deployer/bash/tee/apply_tee.sh services <fleet> <dir> plan 1`, then `apply-plan 1` |
| `infra/tee/releases` | TEE hosts | `deployer/bash/tee/apply_tee.sh releases <fleet> <dir> plan`, then `apply-plan`, with the `<dir>` of services |
| `infra/resolver/foundation` | resolver operator | `resolver-provision.yml`, stage `foundation` |
| `infra/relayer/foundation` | relayer | `relayer-deploy.yml` |

## Check

```sh
aws logs describe-subscription-filters --log-group-name <log-group>   # filterName oxide-log-forwarder
aws cloudwatch get-metric-statistics --namespace AWS/Lambda --metric-name Errors \
  --dimensions Name=FunctionName,Value=oxide-log-forwarder-<env> --statistics Sum --period 300 \
  --start-time <start> --end-time <end>                               # every Sum is 0
```

Do these checks for each log group of the env. In Grafana, the global collector shows new logs with `deployment.environment.name` set to the env.
