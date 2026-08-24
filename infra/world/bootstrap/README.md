# World bootstrap

This tree owns what spans deployables within one environment. Applies require an SSO administrator;
CI only plans.

## Stacks

| Stack | Owns |
| --- | --- |
| `10-observability` | Env alarms topic, OTel collector, resolver-VPC peering |

[`../deploy.yaml`](../deploy.yaml) defines apply and destroy waves. Each stack uses
`oxide-world/<env>/<stack>.tfstate` in the shared state bucket with S3 lockfiles.

## Ordering

Apply this tree after the protocol, relayer and resolver bootstraps: its stacks read their SSM
handles (fleet subnets and security groups, relayer host security group, resolver VPC and route
tables) and fail with a pointed error when one is missing. Destroy it before the resolver bootstrap —
the peering connection blocks the resolver VPC's deletion.

## Apply

```bash
export AWS_PROFILE=oxide
./oxide bootstrap --env dev --tree world
```

## What the telemetry path is

Producers send OTLP/HTTP to the collector's private DNS name. Fleet-VPC producers (tee-router,
tee-registrar, relayer host) reach it directly; their security groups get ingress rules. Resolver-VPC
producers (gateway Lambda, watcher host) reach it over the peering this stack creates: the collector's
private hosted zone is associated with the resolver VPC, and the resolver CIDR gets an ingress rule.
