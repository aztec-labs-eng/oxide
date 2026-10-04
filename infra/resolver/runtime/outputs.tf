output "namestack_id" { value = var.namestack_id }
output "db_proxy_endpoint" { value = aws_db_proxy.resolver.endpoint }
output "public_url" { value = "https://${var.public_domain}" }
output "cloudfront_distribution_id" { value = aws_cloudfront_distribution.resolver.id }
output "api_id" { value = aws_apigatewayv2_api.resolver.id }
output "gateway_function_name" { value = aws_lambda_function.gateway.function_name }
output "gateway_alias_arn" { value = aws_lambda_alias.gateway.arn }
output "watcher_instance_id" { value = aws_instance.watcher.id }
output "watcher_volume_id" { value = aws_ebs_volume.watcher_index.id }
output "log_groups" { value = local.foundation.log_groups }
output "alarm_names" {
  value = [
    aws_cloudwatch_metric_alarm.gateway_errors.alarm_name,
    aws_cloudwatch_metric_alarm.gateway_duration.alarm_name,
    aws_cloudwatch_metric_alarm.gateway_throttles.alarm_name,
    aws_cloudwatch_metric_alarm.api_5xx.alarm_name,
    aws_cloudwatch_metric_alarm.api_429.alarm_name,
    aws_cloudwatch_metric_alarm.valkey_evictions.alarm_name,
    aws_cloudwatch_metric_alarm.valkey_cpu.alarm_name,
    aws_cloudwatch_metric_alarm.db_storage.alarm_name,
    aws_cloudwatch_metric_alarm.db_connections.alarm_name,
    aws_cloudwatch_metric_alarm.watcher_instance.alarm_name,
    aws_cloudwatch_metric_alarm.watcher_health.alarm_name,
    aws_cloudwatch_metric_alarm.watcher_age.alarm_name,
    aws_cloudwatch_metric_alarm.watcher_scan_lag.alarm_name,
    aws_cloudwatch_metric_alarm.broadcast_failures.alarm_name
  ]
}
output "aztec_node_url_parameter" { value = var.aztec_node_url_parameter }
output "sdn_url_parameter" { value = var.sdn_url_parameter }
