# Parameters and secrets

Settings live in SSM Parameter Store and secrets in Secrets Manager. Each one
is declared in `infra/{root,tee}/env.json`.

```text
setting   <ssmRoot>/<environment>/deploy/<NAME>
          <ssmRoot>/<environment>/deploy/<unit-id>/<NAME>
          <ssmRoot>/<environment>/deploy/l2/<rollup-version>/<NAME>

secret    oxide/<environment>/shared/<secret-name>
          oxide-tee-<environment>-<unit-id>/<secret-name>
```

## Environment

| Name | Kind | Set by | Purpose |
| --- | --- | --- | --- |
| `AZTEC_NODE_URL` | setting | you | Default Aztec node |
| `L2_AZTEC_NODE_URL` | setting, per L2 | you, optional | Node for one rollup version |
| `L1_DEPLOYERS` | setting | you | L1 deployer addresses |
| `PORTAL_OWNER` | setting | you | Portal owner address: the PortalFactory owner of every bridge factory, and the owner of the bridge periphery |
| `DEPLOYMENT_MAX_SPEND_WEI` | setting | you | Spend cap for a run of the deployment root |
| `L1_RPC_URL` | secret | you | L1 RPC |
| `L1_VERIFICATION_RPC_URL` | secret | you | Second L1 RPC for verification |
| `AZTEC_NODE_API_KEY` | secret | you | Aztec node API key |
| `L1_DEPLOYER_PRIVATE_KEY` | secret | seeder | Signs contract deployments |
| `L2_DEPLOYER_SECRET` | secret | seeder | Deploys L2 tokens |
| `PORTAL_OWNER_KEYSTORE` | secret | seeder | Portal owner keystore and password; deploys each Portal through the PortalFactory and signs the owner calls of the root |
| `OPERATIONS_FUNDER_PRIVATE_KEY` | secret | seeder | Tops up unit keys |
| `ALERTS_ONCALL_SNS_URL` | secret | you, optional | Grafana OnCall integration that receives the alerts topic |
| `RELEASE_BUCKET`, `*_STATE_BUCKET`, `*_ECR_REPOSITORY`, `ALERTS_TOPIC_ARN`, `RELEASES_KMS_KEY_ARN` | setting | root Terraform | Root outputs |

`infra/root/env.json` also declares the settings and the secrets of the app, such as `NAME_OWNER`, `DOMAIN_OWNER`, `RESOLVER_OPERATOR`, their keystores, `BRIDGE_CLAIM_FPC_PASSWORD` and `L1_METRICS_RPC_URL`. They stay until zk.money takes them over. The deployer does not read them.

## Units

Each unit's workflow creates these and funds its keys.

| Unit | Name | Kind | Purpose |
| --- | --- | --- | --- |
| Fleet | `REGISTRAR_L1_PRIVATE_KEY` | secret | Registrar L1 signer; registers enclaves on the TeeRegistry. The registrar has no L2 account |

A bridge factory has no unit settings or secrets. It uses the environment's L1 deployer and Portal owner.

## GitHub environments

| Name | Used by | Purpose |
| --- | --- | --- |
| `<environment>` | every workflow | AWS role, region, and any required reviewers for the environment |

## Seed and load

The seeder keeps existing values. Supply an input as `<NAME>` or `<NAME>_FILE`.

```sh
corepack yarn deploy seed_aws_params <environment>                    # environment values
corepack yarn deploy seed_aws_params <environment> --unit <unit-id>   # one unit's values
corepack yarn deploy seed_aws_params <environment> --rotate <NAME>    # replace a value

export TARGET_ENVIRONMENT=<environment>
source deployer/bash/shared/load_deploy_env.sh <NAME>...              # load into the shell
```

## Next

- [Catalog](catalog.md): where deployment records live.

## Related

- [Environment setup](../environment-setup.md): seeding a new environment.
