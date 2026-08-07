# vpc

Two-AZ VPC for the resolver's managed data stores and the gateway's Lambda ENIs: public subnets (IGW + one NAT gateway) and private subnets holding RDS, RDS Proxy, ElastiCache, and the gateway ENIs.

One NAT gateway rather than one per AZ is a deliberate cost/availability trade — an AZ outage that takes the NAT with it stops resolves, and gateway availability under load is already capped by design.

## Inputs

`name` (required); `cidr_block` (default `10.20.0.0/16`, split into two /20 public + two /20 private), `tags`.

## Outputs

`vpc_id`, `cidr_block`, `public_subnet_ids`, `private_subnet_ids`, `private_route_table_id`, `nat_public_ip`.
