locals {
  alarm_actions = [var.alarm_topic_arn]
  watcher_dimensions = {
    "service.name"                = "oxide-resolver-watcher"
    "deployment.environment.name" = var.environment
    "oxide.resolver.operator_id"  = var.operator_id
  }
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
  ok_actions          = local.alarm_actions
}
resource "aws_cloudwatch_log_metric_filter" "api_429" {
  name           = "${local.name}-api-429"
  log_group_name = aws_cloudwatch_log_group.api.name
  pattern        = "{ $.status = \"429\" }"
  metric_transformation {
    name      = "Api429-${var.operator_id}"
    namespace = "Oxide/Resolver"
    value     = "1"
  }
}
resource "aws_cloudwatch_metric_alarm" "api_429" {
  alarm_name          = "${local.name}-api-429"
  namespace           = "Oxide/Resolver"
  metric_name         = "Api429-${var.operator_id}"
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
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
  ok_actions          = local.alarm_actions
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
  ok_actions          = local.alarm_actions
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
  dimensions          = { DBInstanceIdentifier = aws_db_instance.resolver.identifier }
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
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
  dimensions          = { DBInstanceIdentifier = aws_db_instance.resolver.identifier }
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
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
  dimensions          = { Environment = var.environment, OperatorId = var.operator_id }
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}
resource "aws_cloudwatch_metric_alarm" "watcher_age" {
  alarm_name          = "${local.name}-watcher-age"
  namespace           = "Oxide"
  metric_name         = "oxide.resolver.watcher.age"
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 3
  threshold           = var.watcher_age_alarm_seconds
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "breaching"
  dimensions          = local.watcher_dimensions
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}
resource "aws_cloudwatch_metric_alarm" "watcher_scan_lag" {
  alarm_name          = "${local.name}-watcher-scan-lag"
  namespace           = "Oxide"
  metric_name         = "oxide.resolver.scan.lag"
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 3
  threshold           = var.watcher_scan_lag_alarm_blocks
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "breaching"
  dimensions          = local.watcher_dimensions
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}
resource "aws_cloudwatch_metric_alarm" "broadcast_failures" {
  alarm_name          = "${local.name}-broadcast-failures"
  namespace           = "Oxide"
  metric_name         = "oxide.resolver.broadcast.count"
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  dimensions          = merge(local.watcher_dimensions, { "oxide.resolver.broadcast_outcome" = "failed" })
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}
resource "aws_cloudwatch_metric_alarm" "funded_oldest_age" {
  alarm_name          = "${local.name}-funded-oldest-age"
  alarm_description   = "A funded resolver SIPA is not broadcast. Check the resolver watcher logs for the broadcast error (last_broadcast_error) and the broadcaster's fee juice. It also fires for SIPAs that broadcast_failures or broadcast_unscreenable report, because those SIPAs stay funded. It is an escalation."
  namespace           = "Oxide"
  metric_name         = "oxide.resolver.sipa.funded_oldest_age"
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 3
  threshold           = var.funded_oldest_age_alarm_seconds
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  dimensions          = local.watcher_dimensions
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}
resource "aws_cloudwatch_metric_alarm" "broadcast_unscreenable" {
  alarm_name          = "${local.name}-broadcast-unscreenable"
  namespace           = "Oxide"
  metric_name         = "oxide.resolver.broadcast.count"
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  dimensions          = merge(local.watcher_dimensions, { "oxide.resolver.broadcast_outcome" = "unscreenable" })
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}
