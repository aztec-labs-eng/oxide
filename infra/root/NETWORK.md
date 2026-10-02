# Shared Oxide network

`infra/root` owns one VPC per configured AWS account and Region. Each
environment in that network gets its own `/20` allocation and two subnets per
tier: public ingress, private service, isolated data, and isolated TEE hosts.

```mermaid
flowchart TB
  V["One account/Region VPC"] --> N["Shared NAT"]
  V --> X["Shared AWS endpoints"]
  V --> E["Environment subnet allocation"]
  E --> P["Public: fleet ALBs"]
  E --> S["Private service: resolver, relayer, TEE tasks, AMI builder"]
  E --> D["Isolated data: RDS and Valkey"]
  E --> H["Isolated hosts: TEE Nitro pools"]
  S -->|external HTTPS| N
  S -->|AWS services| X
  H -->|AWS services only| X
```

The network owns one public NAT gateway in the first AZ, shared S3 and DynamoDB
gateway endpoints, and one two-AZ set of interface endpoints. Service subnets
route external IPv4 traffic through the NAT. Data and host subnets have no
internet default route; host subnets have an S3 gateway endpoint route.

Each environment's network IDs are published as a nonsecret SSM String at
`/oxide/<environment>/shared/network`. Other environment roots and the unit
foundations read that parameter. The owner root uses its resources directly
for the AMI builder. Unit security groups, IAM, resources, state keys, and
receipts remain scoped to environment plus unit ID. The endpoint security
group accepts HTTPS from the environment service and host subnet CIDRs, so
adding a unit does not change the root network resources. Unit IAM and
security groups still decide what each workload can access.

The catalog is `infra/root/env.json`: `networks` holds the account/Region VPC,
AZs, owner environment, and address plan; each `environments` entry points to its
`networkId`. Add another environment to an existing network only when it is in
the same account and Region and has a free, non-overlapping `/20`. The first
`/20` is reserved for network-owned egress and endpoint subnets. Within an
environment `/20`, subnet indices 0–7 are used by the four tiers across two
AZs. Review all CIDR allocations before apply.

The owner environment holds the VPC and its SSM handoffs in its normal root
state. Its root state bucket must exist before initialization. For dev:

```sh
infra/root/scripts/root_terraform.sh dev init
infra/root/scripts/root_terraform.sh dev plan
infra/root/scripts/root_terraform.sh dev apply
```

Apply the owner root before other environment roots or any unit foundation.
When adding an environment, apply the owner root again to publish its subnets
and handoff. Give each environment a unique `rootStateKey` in `env.json`;
`dev` keeps its existing `oxide/root/terraform.tfstate` key. Keep the owner
root and its state while any other environment uses the VPC. The deployment
role needs `ssm:GetParameter` for `/oxide/<environment>/shared/network`.
The one NAT is a deliberate dev egress availability tradeoff: an outage in its
AZ interrupts outbound traffic from both service AZs. Add a second NAT and
AZ-local service routes before requiring resilient egress.

This is a greenfield layout. It does not move resources from existing VPCs;
teardown of the old resources is a separate operation.
