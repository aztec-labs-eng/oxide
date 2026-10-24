resource "aws_cloudwatch_metric_alarm" "stuck_jobs" {
  count               = var.registrar_desired_count
  alarm_name          = "${local.name}-stuck-registration-jobs"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 2
  metric_name         = "oxide.tee_registrar.stuck_jobs"
  namespace           = "Oxide"
  period              = 60
  statistic           = "Maximum"
  threshold           = 0
  treat_missing_data  = "breaching"
  dimensions          = { "service.name" = "oxide-tee-registrar", "deployment.environment.name" = var.environment }
  alarm_actions       = [var.alarm_topic_arn]
  ok_actions          = [var.alarm_topic_arn]
}

resource "aws_cloudwatch_metric_alarm" "expiring_leases" {
  count               = var.registrar_desired_count
  alarm_name          = "${local.name}-expiring-identity-leases"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 2
  metric_name         = "oxide.tee_registrar.expiring_leases"
  namespace           = "Oxide"
  period              = 60
  statistic           = "Maximum"
  threshold           = 0
  treat_missing_data  = "breaching"
  dimensions          = { "service.name" = "oxide-tee-registrar", "deployment.environment.name" = var.environment }
  alarm_actions       = [var.alarm_topic_arn]
  ok_actions          = [var.alarm_topic_arn]
}

resource "aws_cloudwatch_metric_alarm" "unroutable_hosts" {
  count               = var.registrar_desired_count
  alarm_name          = "${local.name}-unroutable-inservice-hosts"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 2
  metric_name         = "oxide.tee_registrar.hosts_without_routable_identity"
  namespace           = "Oxide"
  period              = 60
  statistic           = "Maximum"
  threshold           = 0
  treat_missing_data  = "breaching"
  dimensions          = { "service.name" = "oxide-tee-registrar", "deployment.environment.name" = var.environment }
  alarm_actions       = [var.alarm_topic_arn]
  ok_actions          = [var.alarm_topic_arn]
}

# The registrar reads its L1 key balance at each export. Missing data keeps the last state: the task alarm reports a
# stopped registrar, and a failed L1 read must not clear a low balance.
resource "aws_cloudwatch_metric_alarm" "registrar_eth_low" {
  count               = var.registrar_desired_count
  alarm_name          = "${local.name}-registrar-eth-low"
  alarm_description   = "The registrar L1 key holds less than ${var.registrar_eth_low_threshold} ETH, the level a fleet deploy tops it up from. Registrations fail when it cannot pay L1 gas. Fund the key or rerun the fleet provision."
  comparison_operator = "LessThanThreshold"
  evaluation_periods  = 1
  metric_name         = "oxide.tee_registrar.eth_balance"
  namespace           = "Oxide"
  period              = 300
  statistic           = "Minimum"
  threshold           = var.registrar_eth_low_threshold
  treat_missing_data  = "ignore"
  dimensions          = { "service.name" = "oxide-tee-registrar", "deployment.environment.name" = var.environment }
  alarm_actions       = [var.alarm_topic_arn]
  ok_actions          = [var.alarm_topic_arn]
}

resource "aws_cloudwatch_metric_alarm" "registrar_tasks" {
  count               = var.registrar_desired_count
  alarm_name          = "${local.name}-registrar-task-missing"
  comparison_operator = "LessThanThreshold"
  evaluation_periods  = 2
  metric_name         = "RunningTaskCount"
  namespace           = "ECS/ContainerInsights"
  period              = 60
  statistic           = "Minimum"
  threshold           = 1
  treat_missing_data  = "breaching"
  dimensions = {
    ClusterName = aws_ecs_cluster.fleet.name
    ServiceName = aws_ecs_service.registrar.name
  }
  alarm_actions = [var.alarm_topic_arn]
  ok_actions    = [var.alarm_topic_arn]
}

resource "aws_cloudwatch_metric_alarm" "router_tasks" {
  alarm_name          = "${local.name}-router-tasks-missing"
  comparison_operator = "LessThanThreshold"
  evaluation_periods  = 2
  metric_name         = "RunningTaskCount"
  namespace           = "ECS/ContainerInsights"
  period              = 60
  statistic           = "Minimum"
  threshold           = 2
  treat_missing_data  = "breaching"
  dimensions = {
    ClusterName = aws_ecs_cluster.fleet.name
    ServiceName = aws_ecs_service.router.name
  }
  alarm_actions = [var.alarm_topic_arn]
  ok_actions    = [var.alarm_topic_arn]
}
