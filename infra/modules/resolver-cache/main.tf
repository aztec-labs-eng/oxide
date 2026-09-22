terraform {
  required_version = ">= 1.5.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.72"
    }
    random = {
      source  = "hashicorp/random"
      version = ">= 3.5"
    }
  }
}

# Generated rather than supplied: a tfvar would put the token in a checked-in file, and out-of-band seeding cannot work
# for a value the cache and the composed connection URL must agree on at apply time. It transits Terraform state; the
# real controls are SSE-KMS state and the security-group scoping, and the contents are throwaway counters.
resource "random_password" "auth_token" {
  length = 48
  # ElastiCache rejects / " @ and space in AUTH tokens; the URL-composing caller also needs it URL-safe.
  special          = true
  override_special = "-_~."
}

# The rate limiter's shared store: one cache node holding the fleet-wide token buckets. Reachable only from the
# gateway's security group; TLS in transit with an AUTH token.
#
# Single node, so maintenance and reboots are routine — and during one every resolve is refused, because the gateway
# fails closed rather than let the per-(IP, name) limit be silently bypassed. The knob if that hurts is a second node
# (multi-AZ failover), never fail-open.

resource "aws_elasticache_subnet_group" "this" {
  name        = "oxide-${var.name}"
  description = "oxide-${var.name}: private subnets for the rate-limiter store."
  subnet_ids  = var.private_subnet_ids
  tags        = var.tags
}

resource "aws_security_group" "this" {
  name = "oxide-${var.name}"
  # Wording frozen: a security group description is immutable, so editing it replaces the group, which
  # ElastiCache is attached to. The reachable set is the resolver host, via the from_peer rule below.
  description = "oxide-${var.name}: rate-limiter store, reachable from the resolver gateway fleet only."
  vpc_id      = var.vpc_id
  tags = merge(var.tags, {
    Name = "oxide-${var.name}"
  })
}

# The resolver host lives in the peered default VPC, so it is admitted by CIDR rather than by SG reference
# (cross-VPC SG references need a shared-VPC/ENI relationship that peering alone doesn't give).
resource "aws_vpc_security_group_ingress_rule" "from_peer" {
  security_group_id = aws_security_group.this.id
  description       = "Cache port from the peered VPC carrying the resolver host."
  ip_protocol       = "tcp"
  from_port         = var.port
  to_port           = var.port
  cidr_ipv4         = var.peer_cidr_block
}

resource "aws_vpc_security_group_egress_rule" "all" {
  security_group_id = aws_security_group.this.id
  description       = "Managed-service egress."
  ip_protocol       = "-1"
  cidr_ipv4         = "0.0.0.0/0"
}

resource "aws_elasticache_replication_group" "this" {
  # checkov:skip=CKV_AWS_31:Transit encryption and an AUTH token ARE set below; at-rest encryption is also on.
  # checkov:skip=CKV_AWS_191:at_rest_encryption_type uses the ElastiCache-managed key. Contents are throwaway token-bucket counters, so a CMK buys nothing the SG scoping doesn't.
  replication_group_id = "oxide-${var.name}"
  description          = "oxide ${var.name}: fleet-wide resolver rate-limit token buckets."

  engine         = var.engine
  engine_version = var.engine_version
  node_type      = var.node_type

  num_cache_clusters         = 1
  automatic_failover_enabled = false
  multi_az_enabled           = false

  port                 = var.port
  subnet_group_name    = aws_elasticache_subnet_group.this.name
  security_group_ids   = [aws_security_group.this.id]
  parameter_group_name = var.parameter_group_name

  transit_encryption_enabled = true
  at_rest_encryption_enabled = true
  auth_token                 = random_password.auth_token.result

  # Counters are re-derivable by construction (an empty bucket key reads as a full allowance), so snapshots would only
  # add cost.
  snapshot_retention_limit   = 0
  apply_immediately          = true
  auto_minor_version_upgrade = true

  tags = var.tags
}
