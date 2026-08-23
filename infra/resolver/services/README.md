# services

This per-environment root is applied by `oxide resolver apply` after service images exist.

## Resources

- Resolver gateway Lambda attached to the bootstrap-owned API and VPC.
- Shared service-host instance associated with the environment’s stable EIP.

Terraform owns the instance and function. Deployment scripts install account-service and the resolver
watcher over SSM. The watcher stays disabled until the first cutover.

Bootstrap retains the gateway’s IAM, networking, logs, API, throttles, alarms, and secret slots.
On-chain contracts and ENS remain deploy-owned.

## Inputs

Account and region come from [`../deploy.yaml`](../deploy.yaml). The deploy supplies image URI,
AccountRegistry address, deposit tokens, L1 RPC URL, and gateway sizing.

The gateway resolves key and store secrets by name. Its literal L1 RPC URL enters Lambda
configuration and Terraform state.

## State

`s3://oxide-infra-tfstate-<account-id>/oxide-resolver/<env>/services/terraform.tfstate`

State uses S3 conditional-write locking. Read-only bootstrap CI does not plan this artifact- and
secret-dependent root.
