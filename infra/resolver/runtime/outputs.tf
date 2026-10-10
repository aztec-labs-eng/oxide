output "operator_id" { value = var.operator_id }
output "gateway_function_name" { value = aws_lambda_function.gateway.function_name }
output "gateway_alias_arn" { value = aws_lambda_alias.gateway.arn }
output "watcher_instance_id" { value = aws_instance.watcher.id }
output "aztec_node_url_parameter" { value = var.aztec_node_url_parameter }
output "sdn_url_parameter" { value = var.sdn_url_parameter }
# Foundation values repeated here so the deployer's runtime checks and receipts read one file.
output "db_proxy_endpoint" { value = local.foundation.db_proxy_endpoint }
output "public_url" { value = local.foundation.public_url }
output "cloudfront_distribution_id" { value = local.foundation.cloudfront_distribution_id }
output "api_id" { value = local.foundation.api_id }
output "watcher_volume_id" { value = local.foundation.watcher_volume_id }
output "log_groups" { value = local.foundation.log_groups }
output "alarm_names" {
  value = concat(local.foundation.foundation_alarm_names, [
    aws_cloudwatch_metric_alarm.gateway_errors.alarm_name,
    aws_cloudwatch_metric_alarm.gateway_duration.alarm_name,
    aws_cloudwatch_metric_alarm.gateway_throttles.alarm_name,
    aws_cloudwatch_metric_alarm.watcher_instance.alarm_name
  ])
}
