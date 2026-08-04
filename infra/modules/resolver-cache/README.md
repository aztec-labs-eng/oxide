# resolver-cache

The rate limiter's shared store: one cache node holding the fleet-wide `(requester IP, name)` token buckets, in private subnets, TLS in transit with an AUTH token, reachable from the gateway's security group only.

Single node, so maintenance windows and reboots are routine — and during one every resolve is refused, because the gateway fails closed rather than let the per-(IP, name) limit be silently bypassed. If that frequency ever hurts, the knob is a second node (multi-AZ failover), never fail-open.

Snapshots are off and the at-rest key is the ElastiCache-managed one: an absent bucket key reads as a full allowance, so the contents are re-derivable by construction and worth nothing to an attacker. The AUTH token is generated here rather than supplied — a tfvar would put it in a checked-in file, and out-of-band seeding cannot work for a value the cache and the composed connection URL must agree on at apply time. It transits Terraform state; SSE-KMS state plus the security-group scoping are the real controls. Do not carry that reasoning over to `resolver-db`, which holds sender↔recipient linkage.

## Inputs

`name`, `vpc_id`, `private_subnet_ids`, `gateway_security_group_id` (required); `engine` (default `valkey`, needs provider ≥ 5.72), `engine_version`, `parameter_group_name`, `node_type`, `port`, `tags`.

## Outputs

`endpoint`, `port`, `auth_token` (sensitive), `security_group_id`.
