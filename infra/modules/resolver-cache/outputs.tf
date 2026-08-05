output "endpoint" {
  description = "Primary endpoint hostname the gateway connects to."
  value       = aws_elasticache_replication_group.this.primary_endpoint_address
}

output "port" {
  description = "Cache port, for composing the connection URL."
  value       = var.port
}

output "auth_token" {
  description = "AUTH token. Consumed by the caller composing the connection-URL secret."
  value       = random_password.auth_token.result
  sensitive   = true
}

output "security_group_id" {
  description = "Security group on the cache (admits the gateway SG only)."
  value       = aws_security_group.this.id
}
