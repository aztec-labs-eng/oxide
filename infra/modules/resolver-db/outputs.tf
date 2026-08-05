output "proxy_endpoint" {
  description = "RDS Proxy hostname. Every client connects here, never to the instance directly."
  value       = aws_db_proxy.this.endpoint
}

output "instance_endpoint" {
  description = "Instance hostname. For operator sessions and diagnostics only."
  value       = aws_db_instance.this.address
}

output "database_name" {
  description = "Initial database name, for composing the connection URL."
  value       = var.database_name
}

output "master_username" {
  description = "Master role name, for composing the connection URL."
  value       = var.master_username
}

output "master_password" {
  description = "Master password. Consumed by the caller composing the connection-URL secret."
  value       = random_password.master.result
  sensitive   = true
}

output "credential_secret_arn" {
  description = "ARN of the {username, password} secret RDS Proxy authenticates with."
  value       = aws_secretsmanager_secret.master.arn
}

output "db_security_group_id" {
  description = "Security group on the instance (admits the proxy only)."
  value       = aws_security_group.db.id
}

output "proxy_security_group_id" {
  description = "Security group on the proxy (admits the gateway SG + the peered CIDR)."
  value       = aws_security_group.proxy.id
}
