resource "random_password" "valkey" {
  length  = 48
  special = false
}

resource "aws_elasticache_subnet_group" "resolver" {
  name       = "${local.name}-data"
  subnet_ids = local.network.data_subnet_ids
}

resource "aws_elasticache_replication_group" "resolver" {
  replication_group_id       = "${local.short}-valkey"
  description                = "Resolver rate limiter"
  engine                     = "valkey"
  engine_version             = var.valkey_engine_version
  node_type                  = var.valkey_node_type
  num_cache_clusters         = 1
  automatic_failover_enabled = false
  port                       = 6379
  subnet_group_name          = aws_elasticache_subnet_group.resolver.name
  security_group_ids         = [aws_security_group.valkey.id]
  transit_encryption_enabled = true
  at_rest_encryption_enabled = true
  auth_token                 = random_password.valkey.result
  snapshot_retention_limit   = 0
  apply_immediately          = true
}
