# World tree

This tree owns what spans deployables within one environment. Applies require an SSO administrator;
CI only plans.

## Roots

| Root   | Owns                                                                  | Applies                          |
| ------ | --------------------------------------------------------------------- | -------------------------------- |
| `pre`  | Env CMK, env-wide secret slots, deploy-ledger table, CI plan identity | Before the deployable bootstraps |
| `post` | Env alarms topic, OTel collector, resolver-VPC peering                | After the deployable bootstraps  |

[`deploy.yaml`](./deploy.yaml) declares them as flat sibling roots (`layout: roots`) with state at
`oxide-world/<env>/<root>.tfstate` in the shared state bucket.

## Ordering

```bash
export AWS_PROFILE=oxide
./oxide state provision --env dev
./oxide world bootstrap --env dev --only pre
# ... protocol, relayer and resolver bootstraps ...
./oxide world bootstrap --env dev --only post
```

`post` reads the deployables' SSM handles (fleet subnets and security groups, relayer host security
group, resolver VPC and route tables) and fails with a pointed error when one is missing. Destroy
inverts the order: `post` before the resolver bootstrap — the peering connection blocks the resolver
VPC's deletion — and `pre` last.

## What the telemetry path is

Producers send OTLP/HTTP to the collector's private DNS name. Fleet-VPC producers (tee-router,
tee-registrar, relayer host) reach it directly; their security groups get ingress rules. Resolver-VPC
producers (gateway Lambda, watcher host) reach it over the peering `post` creates: the collector's
private hosted zone is associated with the resolver VPC, and the resolver CIDR gets an ingress rule.
