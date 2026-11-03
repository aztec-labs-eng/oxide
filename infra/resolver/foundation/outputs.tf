output "vpc_id" { value = local.network.vpc_id }
output "environment" { value = var.environment }
output "operator_id" { value = var.operator_id }
output "aws_region" { value = var.aws_region }
output "public_subnet_ids" { value = local.network.public_subnet_ids }
output "service_subnet_ids" { value = local.network.service_subnet_ids }
output "data_subnet_ids" { value = local.network.data_subnet_ids }
output "gateway_security_group_id" { value = aws_security_group.gateway.id }
output "watcher_security_group_id" { value = aws_security_group.watcher.id }
output "otel_metrics_endpoint_url" { value = data.aws_ssm_parameter.otel_collector_endpoint.insecure_value }
output "proxy_security_group_id" { value = aws_security_group.proxy.id }
output "repository_url" { value = data.aws_ecr_repository.resolver.repository_url }
output "repository_arn" { value = data.aws_ecr_repository.resolver.arn }
output "db_identifier" { value = aws_db_instance.resolver.identifier }
output "db_name" { value = var.db_name }
output "db_endpoint" { value = aws_db_instance.resolver.endpoint }
output "db_master_secret_arn" { value = aws_db_instance.resolver.master_user_secret[0].secret_arn }
output "valkey_endpoint" { value = aws_elasticache_replication_group.resolver.primary_endpoint_address }
locals {
  secret_arns = merge(
    { for name, secret in aws_secretsmanager_secret.resolver : name => secret.arn },
    { for slot, name in local.shared_secret_slots : slot => data.aws_secretsmanager_secret.shared[name].arn },
    {
      "l2-account-secret" = aws_secretsmanager_secret.resolver["l2-account"].arn
      "l2-account-salt"   = aws_secretsmanager_secret.resolver["l2-account"].arn
    }
  )
}
output "secret_arns" { value = local.secret_arns }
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

# Consumed by infra/resolver/runtime through terraform_remote_state.
output "db_proxy_endpoint" { value = aws_db_proxy.resolver.endpoint }
output "db_proxy_name" { value = aws_db_proxy.resolver.name }
output "api_id" { value = aws_apigatewayv2_api.resolver.id }
output "api_execution_arn" { value = aws_apigatewayv2_api.resolver.execution_arn }
output "api_throttle" {
  value = {
    rate_limit  = aws_apigatewayv2_stage.live.default_route_settings[0].throttling_rate_limit
    burst_limit = aws_apigatewayv2_stage.live.default_route_settings[0].throttling_burst_limit
  }
}
output "stage_name" { value = aws_apigatewayv2_stage.live.name }
output "authorizer_id" { value = aws_apigatewayv2_authorizer.origin.id }
output "cloudfront_distribution_id" { value = aws_cloudfront_distribution.resolver.id }
output "public_domain" { value = var.public_domain }
output "origin_domain" { value = var.origin_domain }
output "public_url" { value = "https://${var.public_domain}" }
output "gateway_role_arn" { value = aws_iam_role.gateway.arn }
output "watcher_role_id" { value = aws_iam_role.watcher.id }
output "watcher_instance_profile_name" { value = aws_iam_instance_profile.watcher.name }
output "watcher_subnet_id" { value = data.aws_subnet.watcher.id }
output "watcher_volume_id" { value = aws_ebs_volume.watcher_index.id }
output "foundation_alarm_names" {
  value = [
    aws_cloudwatch_metric_alarm.api_5xx.alarm_name,
    aws_cloudwatch_metric_alarm.api_429.alarm_name,
    aws_cloudwatch_metric_alarm.valkey_evictions.alarm_name,
    aws_cloudwatch_metric_alarm.valkey_cpu.alarm_name,
    aws_cloudwatch_metric_alarm.db_storage.alarm_name,
    aws_cloudwatch_metric_alarm.db_connections.alarm_name,
    aws_cloudwatch_metric_alarm.watcher_health.alarm_name,
    aws_cloudwatch_metric_alarm.watcher_age.alarm_name,
    aws_cloudwatch_metric_alarm.watcher_scan_lag.alarm_name,
    aws_cloudwatch_metric_alarm.broadcast_failures.alarm_name,
    aws_cloudwatch_metric_alarm.broadcast_unscreenable.alarm_name
  ]
}
