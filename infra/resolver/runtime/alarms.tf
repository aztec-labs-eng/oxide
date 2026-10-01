locals {
  alarm_actions = [var.alarm_topic_arn]
}
resource "aws_cloudwatch_metric_alarm" "gateway_errors" {
  alarm_name          = "${local.name}-gateway-errors"
  namespace           = "AWS/Lambda"
  metric_name         = "Errors"
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  dimensions          = { FunctionName = aws_lambda_function.gateway.function_name }
  alarm_actions       = local.alarm_actions
}
resource "aws_cloudwatch_metric_alarm" "gateway_duration" {
  alarm_name          = "${local.name}-gateway-duration"
  namespace           = "AWS/Lambda"
  metric_name         = "Duration"
  extended_statistic  = "p95"
  period              = 300
  evaluation_periods  = 1
  threshold           = var.api_integration_timeout_ms * 0.8
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  dimensions          = { FunctionName = aws_lambda_function.gateway.function_name }
  alarm_actions       = local.alarm_actions
}
resource "aws_cloudwatch_metric_alarm" "gateway_throttles" {
  alarm_name          = "${local.name}-gateway-throttles"
  namespace           = "AWS/Lambda"
  metric_name         = "Throttles"
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  dimensions          = { FunctionName = aws_lambda_function.gateway.function_name }
  alarm_actions       = local.alarm_actions
}
resource "aws_cloudwatch_metric_alarm" "api_5xx" {
  alarm_name          = "${local.name}-api-5xx"
  namespace           = "AWS/ApiGateway"
  metric_name         = "5xx"
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  dimensions          = { ApiId = aws_apigatewayv2_api.resolver.id, Stage = aws_apigatewayv2_stage.live.name }
  alarm_actions       = local.alarm_actions
}
resource "aws_cloudwatch_log_metric_filter" "api_429" {
  name           = "${local.name}-api-429"
  log_group_name = local.foundation.log_groups.api
  pattern        = "{ $.status = \"429\" }"
  metric_transformation {
    name      = "Api429"
    namespace = "Oxide/Resolver"
    value     = "1"
  }
}
resource "aws_cloudwatch_metric_alarm" "api_429" {
  alarm_name          = "${local.name}-api-429"
  namespace           = "Oxide/Resolver"
  metric_name         = "Api429"
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
}
resource "aws_cloudwatch_metric_alarm" "valkey_evictions" {
  alarm_name          = "${local.name}-valkey-evictions"
  namespace           = "AWS/ElastiCache"
  metric_name         = "Evictions"
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  dimensions          = { CacheClusterId = "${local.short}-valkey-001" }
  alarm_actions       = local.alarm_actions
}
resource "aws_cloudwatch_metric_alarm" "valkey_cpu" {
  alarm_name          = "${local.name}-valkey-cpu-or-missing"
  namespace           = "AWS/ElastiCache"
  metric_name         = "EngineCPUUtilization"
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = 3
  threshold           = 95
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "breaching"
  dimensions          = { CacheClusterId = "${local.short}-valkey-001" }
  alarm_actions       = local.alarm_actions
}
resource "aws_cloudwatch_metric_alarm" "db_storage" {
  alarm_name          = "${local.name}-db-storage"
  namespace           = "AWS/RDS"
  metric_name         = "FreeStorageSpace"
  statistic           = "Minimum"
  period              = 300
  evaluation_periods  = 2
  threshold           = 5 * 1024 * 1024 * 1024
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "breaching"
  dimensions          = { DBInstanceIdentifier = local.foundation.db_identifier }
  alarm_actions       = local.alarm_actions
}
resource "aws_cloudwatch_metric_alarm" "db_connections" {
  alarm_name          = "${local.name}-db-connections"
  namespace           = "AWS/RDS"
  metric_name         = "DatabaseConnections"
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = 2
  threshold           = var.db_connection_alarm_threshold
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  dimensions          = { DBInstanceIdentifier = local.foundation.db_identifier }
  alarm_actions       = local.alarm_actions
}
resource "aws_cloudwatch_metric_alarm" "watcher_instance" {
  alarm_name          = "${local.name}-watcher-instance"
  namespace           = "AWS/EC2"
  metric_name         = "StatusCheckFailed"
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 2
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "breaching"
  dimensions          = { InstanceId = aws_instance.watcher.id }
  alarm_actions       = local.alarm_actions
}
resource "aws_cloudwatch_metric_alarm" "watcher_health" {
  alarm_name          = "${local.name}-watcher-health"
  namespace           = "Oxide/Resolver"
  metric_name         = "WatcherHealthy"
  statistic           = "Minimum"
  period              = 60
  evaluation_periods  = 3
  threshold           = 1
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "breaching"
  dimensions          = { Environment = var.environment }
  alarm_actions       = local.alarm_actions
}
resource "aws_cloudwatch_metric_alarm" "watcher_age" {
  alarm_name          = "${local.name}-watcher-age"
  namespace           = "Oxide/Resolver"
  metric_name         = "WatcherAgeSeconds"
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 3
  threshold           = var.watcher_age_alarm_seconds
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "breaching"
  dimensions          = { Environment = var.environment }
  alarm_actions       = local.alarm_actions
}
resource "aws_cloudwatch_metric_alarm" "watcher_scan_lag" {
  alarm_name          = "${local.name}-watcher-scan-lag"
  namespace           = "Oxide/Resolver"
  metric_name         = "WatcherScanLagBlocks"
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 3
  threshold           = var.watcher_scan_lag_alarm_blocks
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "breaching"
  dimensions          = { Environment = var.environment }
  alarm_actions       = local.alarm_actions
}
resource "aws_cloudwatch_log_metric_filter" "broadcast_failures" {
  name           = "${local.name}-broadcast-failures"
  log_group_name = local.foundation.log_groups.watcher
  pattern        = "\"processing failed for sipa\""
  metric_transformation {
    name      = "BroadcastFailures"
    namespace = "Oxide/Resolver"
    value     = "1"
  }
}
resource "aws_cloudwatch_metric_alarm" "broadcast_failures" {
  alarm_name          = "${local.name}-broadcast-failures"
  namespace           = "Oxide/Resolver"
  metric_name         = "BroadcastFailures"
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
}
