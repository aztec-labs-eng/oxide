# Parameters and secrets

Settings live in SSM Parameter Store and secrets in Secrets Manager. Each one
is declared in `infra/{root,tee,resolver,relayer}/env.json`.

```text
setting   <ssmRoot>/<environment>/deploy/<NAME>
          <ssmRoot>/<environment>/deploy/<unit-id>/<NAME>
          <ssmRoot>/<environment>/deploy/l2/<rollup-version>/<NAME>

secret    oxide/<environment>/shared/<secret-name>
          oxide-<tee|resolver|relayer>-<environment>-<unit-id>/<secret-name>
```

## Environment

| Name | Kind | Set by | Purpose |
| --- | --- | --- | --- |
| `AZTEC_NODE_URL` | setting | you | Default Aztec node |
| `L2_AZTEC_NODE_URL` | setting, per L2 | you, optional | Node for one rollup version |
| `L1_DEPLOYERS` | setting | you | L1 deployer addresses |
| `PORTAL_OWNER` | setting | you | Portal owner address: the PortalFactory owner of every bridge factory, and the owner of the bridge periphery |
| `NAME_OWNER` | setting | you, optional | Names owner; defaults to the Portal owner |
| `DOMAIN_OWNER` | setting | you, optional | NameRegistry domain owner, which signs name claims and registration terms; defaults to the names owner |
| `RESOLVER_OPERATOR` | setting | you, optional | Resolver operator address that users' records name; defaults to the names owner |
| `BRIDGE_CLAIM_FPC_CLASS_ID` | setting | you | Wallet team's ClaimFPC class ID |
| `BRIDGE_MAX_SPEND_WEI` | setting | you | Spend cap for a bridge run, a bridge factory run or a feature run |
| `NAME_MAX_SPEND_WEI` | setting | you | Spend cap for a name run |
| `RESOLVER_SDN_URL` | setting | you | Sanctions list for the resolver |
| `RELAYER_ALLOW_UNPROFITABLE` | setting | you, optional | Test environments only |
| `L1_RPC_URL` | secret | you | L1 RPC |
| `L1_VERIFICATION_RPC_URL` | secret | you | Second L1 RPC for verification |
| `L1_METRICS_RPC_URL` | secret | you | L1 RPC for the L1 observer |
| `AZTEC_NODE_API_KEY` | secret | you | Aztec node API key |
| `L1_DEPLOYER_PRIVATE_KEY` | secret | seeder | Signs contract deployments |
| `L2_DEPLOYER_SECRET` | secret | seeder | Deploys L2 tokens and broadcasters |
| `PORTAL_OWNER_KEYSTORE` | secret | seeder | Portal owner keystore and password; deploys each Portal through the PortalFactory and signs the owner calls of a feature |
| `NAME_OWNER_KEYSTORE` | secret | seeder, optional | Names owner keystore |
| `DOMAIN_OWNER_KEYSTORE` | secret | seeder, optional | Domain owner keystore; signs the name claim of the names smoke test |
| `RESOLVER_OPERATOR_KEYSTORE` | secret | seeder, optional | Resolver operator keystore; writes the operator entry |
| `BRIDGE_CLAIM_FPC_PASSWORD` | secret | seeder | ClaimFPC password |
| `OPERATIONS_FUNDER_PRIVATE_KEY` | secret | seeder | Tops up unit keys |
| `ALERTS_ONCALL_SNS_URL` | secret | you, optional | Grafana OnCall integration that receives the alerts topic |
| `RELEASE_BUCKET`, `*_STATE_BUCKET`, `*_ECR_REPOSITORY`, `ALERTS_TOPIC_ARN`, `RELEASES_KMS_KEY_ARN` | setting | root Terraform | Root outputs |

## Units

Each unit's workflow creates these and funds its keys.

| Unit | Name | Kind | Purpose |
| --- | --- | --- | --- |
| Fleet | `REGISTRAR_L1_PRIVATE_KEY` | secret | Registrar L1 signer; registers enclaves on the TeeRegistry. The registrar has no L2 account |
| Resolver operator | `RESOLVER_DB_APP` | secret | Database user |
| Resolver operator | `RESOLVER_DB_URL` | secret | Database URL |
| Resolver operator | `RESOLVER_VALKEY_URL` | secret | Cache URL |
| Resolver operator | `RESOLVER_PRIVATE_KEY` | secret | Resolver circuit key |
| Resolver operator | `RESOLVER_L2_ACCOUNT` | secret | Watcher L2 account |
| Relayer | `RELAYER_L1_PRIVATE_KEY` | secret | Relayer L1 signer |
| Relayer | `RELAYER_PAYOUT_TOKENS` | setting, optional | Payout tokens to accept |
| Relayer | `RELAYER_EXCLUDE_PORTALS` | setting, optional | Portals to skip |

A bridge factory has no unit settings or secrets. It uses the environment's L1 deployer and Portal owner.

## GitHub environments

| Name | Used by | Purpose |
| --- | --- | --- |
| `<environment>` | every workflow | AWS role and region of the environment |
| `operator-review` | `deploy-oxide.yml` | Required reviewers approve a deployment before it is saved |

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
