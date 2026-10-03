output "vpc_id" { value = local.network.vpc_id }
output "environment" { value = var.environment }
output "namestack_id" { value = var.namestack_id }
output "aws_region" { value = var.aws_region }
output "public_subnet_ids" { value = local.network.public_subnet_ids }
output "service_subnet_ids" { value = local.network.service_subnet_ids }
output "data_subnet_ids" { value = local.network.data_subnet_ids }
output "gateway_security_group_id" { value = aws_security_group.gateway.id }
output "watcher_security_group_id" { value = aws_security_group.watcher.id }
output "proxy_security_group_id" { value = aws_security_group.proxy.id }
output "repository_url" { value = data.aws_ecr_repository.resolver.repository_url }
output "repository_arn" { value = data.aws_ecr_repository.resolver.arn }
output "db_identifier" { value = aws_db_instance.resolver.identifier }
output "db_name" { value = var.db_name }
output "db_endpoint" { value = aws_db_instance.resolver.endpoint }
output "db_master_secret_arn" { value = aws_db_instance.resolver.master_user_secret[0].secret_arn }
output "valkey_endpoint" { value = aws_elasticache_replication_group.resolver.primary_endpoint_address }
output "secret_arns" {
  value = merge(
    { for name, secret in aws_secretsmanager_secret.resolver : name => secret.arn },
    { for slot, name in local.shared_secret_slots : slot => data.aws_secretsmanager_secret.shared[name].arn },
    {
      "l2-account-secret" = aws_secretsmanager_secret.resolver["l2-account"].arn
      "l2-account-salt"   = aws_secretsmanager_secret.resolver["l2-account"].arn
    }
  )
}
output "secrets_kms_key_arn" { value = aws_kms_key.secrets.arn }
output "shared_secrets_kms_key_arn" { value = data.aws_kms_key.shared_secrets.arn }
output "log_groups" {
  value = { gateway = aws_cloudwatch_log_group.gateway.name, authorizer = aws_cloudwatch_log_group.authorizer.name, watcher = aws_cloudwatch_log_group.watcher.name, bootstrap = aws_cloudwatch_log_group.bootstrap.name, api = aws_cloudwatch_log_group.api.name }
}
output "log_group_arns" {
  value = {
    gateway    = aws_cloudwatch_log_group.gateway.arn
    authorizer = aws_cloudwatch_log_group.authorizer.arn
    watcher    = aws_cloudwatch_log_group.watcher.arn
    bootstrap  = aws_cloudwatch_log_group.bootstrap.arn
    api        = aws_cloudwatch_log_group.api.arn
  }
}
output "bootstrap_instance_id" { value = try(aws_instance.bootstrap[0].id, null) }
