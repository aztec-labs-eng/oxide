# Resolver bootstrap

This tree owns durable resolver and account-service infrastructure: CMK, deploy role, ECR, VPC,
stores, service substrate, signing keys, and Terraform state.

## Stacks

| Stack | Owns |
| --- | --- |
| `00-core` | CMK, deploy role, boundary, OIDC, ECR |
| `10-network` | Resolver VPC and subnets |
| `20-edge` | Gateway substrate, service host, UI, secret slots, alarms |
| `20-data` | Postgres, ElastiCache, store URLs |
| `30-access` | Resolver deploy-role grants |
| `30-keys` | Resolver signing keys; excluded from destroy waves |

[`../deploy.yaml`](../deploy.yaml) defines waves and environment placement. Bootstrap state uses
`oxide-resolver/<env>/<stack>.tfstate`; deploy-time services use
`oxide-resolver/<env>/services/terraform.tfstate`.

Resolver parameters and secrets use `/oxide/<env>/resolver/*` and
`oxide/<env>/resolver/*`. Protocol and relayer prefixes remain separately scoped.

The service host and stores share the resolver VPC. The gateway and watcher receive store access by
security group. The watcher instance is created later by `infra/resolver/services`.

## Cross-layer inputs

The resolver role reads named protocol facts, manifest handles, version values, and input secrets.
It publishes resolver URLs into the protocol-owned manifest through a scoped managed policy.

The protocol deploy role cannot manage resolver keys, images, host, or gateway.

## Apply

Requirements: AdministratorAccess session, Terraform 1.15.x, GitHub Actions OIDC provider, and a
matching environment in `infra/resolver/deploy.yaml`.

```bash
export AWS_PROFILE=oxide
export ENV_NAME=dev
deploy/bootstrap.sh --tree resolver
```

Operate one state directly:

```bash
OXIDE_TREE=resolver deploy/util/terraform-stack.sh plan 20-edge
```

## Signing keys

`30-keys` provisions resolver identities from `keys/<env>.keys.yaml`. Handles are published below
`/oxide/<env>/resolver/keys/*`. Wrapped keys and KMS-native keys retain their declared custody tier.

Destroy requires `ephemeral: true`; signing keys remain protected. See the protocol bootstrap
README for disposable-environment behavior.
