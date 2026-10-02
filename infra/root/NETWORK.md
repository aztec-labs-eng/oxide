# Oxide environment network

Each deployment environment owns one VPC in its own `infra/root` Terraform
state. The VPC has two subnets per tier: public ingress, private service,
isolated data, and isolated TEE hosts.

```mermaid
flowchart TB
  V["One environment VPC"] --> N["NAT"]
  V --> X["AWS endpoints"]
  V --> E["Environment subnets"]
  E --> P["Public: fleet ALBs"]
  E --> S["Private service: resolver, relayer, TEE tasks, AMI builder"]
  E --> D["Isolated data: RDS and Valkey"]
  E --> H["Isolated hosts: TEE Nitro pools"]
  S -->|external HTTPS| N
  S -->|AWS services| X
  H -->|AWS services only| X
```

The network owns one public NAT gateway in the first AZ, S3 and DynamoDB
gateway endpoints, and one two-AZ set of interface endpoints. Service subnets
route external IPv4 traffic through the NAT. Data and host subnets have no
internet default route; host subnets have an S3 gateway endpoint route.

The environment's network IDs are published as a nonsecret SSM String at
`/oxide/<environment>/shared/network`. Unit foundations read that parameter;
the root uses its resources directly for the AMI builder. Unit security groups,
IAM, resources, state keys, and receipts remain scoped to environment plus unit
ID. The endpoint security group accepts HTTPS from the environment service and
host subnet CIDRs, so adding a unit does not change the root network resources.
Unit IAM and
security groups still decide what each workload can access.

`infra/root/network_config.tf` has one entry per environment: a `/16` VPC CIDR
and two pinned AZs. Terraform reserves the first `/20` for egress and endpoint
subnets, and uses the second `/20` for the environment's subnets. Within that
second `/20`, subnet indices 0–7 serve the four tiers across two AZs. Account
and Region come from `deployments/environments/<environment>.json`. The network
ID is derived from the environment and Region. Review the VPC CIDR and AZs
before apply.

The environment's root state bucket must exist before initialization. For dev:

```sh
infra/root/scripts/root_terraform.sh dev init
infra/root/scripts/root_terraform.sh dev plan
infra/root/scripts/root_terraform.sh dev apply
```

Apply an environment's root before its unit foundations. Give each environment
a unique `rootStateKey` in `deployments/environments/<environment>.json`; `dev`
keeps its existing `oxide/root/terraform.tfstate` key. The deployment role needs
`ssm:GetParameter` for `/oxide/<environment>/shared/network`.
The one NAT is a deliberate dev egress availability tradeoff: an outage in its
AZ interrupts outbound traffic from both service AZs. Add a second NAT and
AZ-local service routes before requiring resilient egress.

This is a greenfield layout. It does not move resources from existing VPCs;
teardown of the old resources is a separate operation.
