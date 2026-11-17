locals {
  alarm_actions = var.alarm_topic_arn == null ? [] : [var.alarm_topic_arn]
  dimensions    = { Environment = var.environment, InstanceId = aws_instance.relayer.id }
}

resource "aws_cloudwatch_metric_alarm" "instance" {
  alarm_name          = "${local.name}-instance-status"
  namespace           = "AWS/EC2"
  metric_name         = "StatusCheckFailed"
  dimensions          = { InstanceId = aws_instance.relayer.id }
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 2
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_description   = "An EC2 status check of the relayer host failed. No data is not a breach, because a new instance sends no data for about 6 minutes. The process-unhealthy alarm detects a stopped relayer host."
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}
resource "aws_cloudwatch_metric_alarm" "healthy" {
  alarm_name          = "${local.name}-process-unhealthy"
  namespace           = "Oxide/Relayer"
  metric_name         = "RelayerHealthy"
  dimensions          = local.dimensions
  statistic           = "Minimum"
  period              = 60
  evaluation_periods  = 3
  threshold           = 1
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "breaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}
resource "aws_cloudwatch_metric_alarm" "cursor_age" {
  alarm_name          = "${local.name}-cursor-stale"
  namespace           = "Oxide"
  metric_name         = "oxide.relayer.watcher.age"
  dimensions          = { "service.name" = "oxide-relayer", "deployment.environment.name" = var.environment, "oxide.relayer.stream" = "l1_operation_broadcaster" }
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 3
  threshold           = var.cursor_age_alarm_seconds
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "breaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}
resource "aws_cloudwatch_metric_alarm" "disk_free" {
  alarm_name          = "${local.name}-disk-low"
  namespace           = "Oxide/Relayer"
  metric_name         = "DiskFreeBytes"
  dimensions          = local.dimensions
  statistic           = "Minimum"
  period              = 60
  evaluation_periods  = 3
  threshold           = var.disk_free_alarm_gb * 1024 * 1024 * 1024
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "breaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}
