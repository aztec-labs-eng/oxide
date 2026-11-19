locals {
  alarm_actions = var.alarm_topic_arn == null ? [] : [var.alarm_topic_arn]
  dimensions    = { Environment = var.environment, RollupVersion = var.rollup_version }
}

resource "aws_cloudwatch_metric_alarm" "instance" {
  alarm_name          = "${local.name}-instance-status"
  namespace           = "AWS/EC2"
  metric_name         = "StatusCheckFailed"
  dimensions          = { InstanceId = aws_instance.snapshot.id }
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 2
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_description   = "An EC2 status check of the snapshot host failed. The service-unhealthy alarm detects a stopped host."
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}
resource "aws_cloudwatch_metric_alarm" "service" {
  alarm_name          = "${local.name}-service-unhealthy"
  namespace           = "Oxide/Snapshot"
  metric_name         = "ServiceHealthy"
  dimensions          = local.dimensions
  statistic           = "Minimum"
  period              = 60
  evaluation_periods  = 3
  threshold           = 1
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "breaching"
  alarm_description   = "The snapshot container is not running, its volume is not mounted, or its /status is not 200. It stays on during a first serve of an archive without world_state/, until that serve builds the trees."
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}
resource "aws_cloudwatch_metric_alarm" "endpoint" {
  alarm_name          = "${local.name}-endpoint-unhealthy"
  namespace           = "Oxide/Snapshot"
  metric_name         = "EndpointHealthy"
  dimensions          = local.dimensions
  statistic           = "Minimum"
  period              = 60
  evaluation_periods  = 3
  threshold           = 1
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "breaching"
  alarm_description   = "Through the public URL, aztec_getNodeInfo failed, or aztec_getBlockNumber failed or did not return the pinned block."
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}
resource "aws_cloudwatch_metric_alarm" "disk_free" {
  alarm_name          = "${local.name}-disk-low"
  namespace           = "Oxide/Snapshot"
  metric_name         = "DiskFreeBytes"
  dimensions          = local.dimensions
  statistic           = "Minimum"
  period              = 60
  evaluation_periods  = 3
  threshold           = var.disk_free_alarm_gb * 1024 * 1024 * 1024
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_description   = "Free space on the state volume is below the threshold. The probe sends no value while the volume is unmounted, which service-unhealthy reports."
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}
resource "aws_cloudwatch_metric_alarm" "target_5xx" {
  alarm_name          = "${local.name}-server-errors"
  namespace           = "AWS/ApplicationELB"
  metric_name         = "HTTPCode_Target_5XX_Count"
  dimensions          = { LoadBalancer = aws_lb.origin.arn_suffix, TargetGroup = aws_lb_target_group.snapshot.arn_suffix }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = var.target_5xx_alarm_count
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}

# An outside probe: Route 53 health checkers in several regions fetch /status through CloudFront.
resource "aws_route53_health_check" "public" {
  fqdn              = local.public_domain
  type              = "HTTPS"
  port              = 443
  resource_path     = "/status"
  enable_sni        = true
  request_interval  = 30
  failure_threshold = 3
  tags              = { Name = "${local.name}-public" }
}
resource "aws_cloudwatch_metric_alarm" "public" {
  alarm_name          = "${local.name}-public-unreachable"
  namespace           = "AWS/Route53"
  metric_name         = "HealthCheckStatus"
  dimensions          = { HealthCheckId = aws_route53_health_check.public.id }
  statistic           = "Minimum"
  period              = 60
  evaluation_periods  = 3
  threshold           = 1
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "breaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}
