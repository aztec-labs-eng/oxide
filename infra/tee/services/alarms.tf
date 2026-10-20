locals {
  registrar_dimensions = {
    "service.name"                = "oxide-tee-registrar"
    "deployment.environment.name" = var.environment
    "oxide.tee.fleet_id"          = var.fleet_id
  }
  router_dimensions = {
    "service.name"                = "oxide-tee-router"
    "deployment.environment.name" = var.environment
    "oxide.tee.fleet_id"          = var.fleet_id
  }
}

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
  dimensions          = local.registrar_dimensions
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
  dimensions          = local.registrar_dimensions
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
  dimensions          = local.registrar_dimensions
  alarm_actions       = [var.alarm_topic_arn]
  ok_actions          = [var.alarm_topic_arn]
}

# A router that stops publishing is also a fault, so missing data breaches.
resource "aws_cloudwatch_metric_alarm" "no_routable_target" {
  count               = var.registrar_desired_count
  alarm_name          = "${local.name}-no-routable-target"
  comparison_operator = "LessThanThreshold"
  evaluation_periods  = 2
  metric_name         = "oxide.tee_router.target.routable"
  namespace           = "Oxide"
  period              = 60
  statistic           = "Maximum"
  threshold           = 1
  treat_missing_data  = "breaching"
  dimensions          = local.router_dimensions
  alarm_actions       = [var.alarm_topic_arn]
  ok_actions          = [var.alarm_topic_arn]
}

resource "aws_cloudwatch_metric_alarm" "unroutable_requests" {
  count               = var.registrar_desired_count
  alarm_name          = "${local.name}-unroutable-requests"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 2
  threshold           = var.router_unroutable_request_threshold
  treat_missing_data  = "notBreaching"
  alarm_actions       = [var.alarm_topic_arn]
  ok_actions          = [var.alarm_topic_arn]

  metric_query {
    id          = "unroutable"
    expression  = "FILL(no_tee_routable, 0) + FILL(tee_unreachable, 0)"
    label       = "Requests with no routable or reachable TEE"
    return_data = true
  }
  dynamic "metric_query" {
    for_each = toset(["no_tee_routable", "tee_unreachable"])
    content {
      id = metric_query.value
      metric {
        metric_name = "oxide.tee_router.request.count"
        namespace   = "Oxide"
        period      = 300
        stat        = "Sum"
        dimensions  = merge(local.router_dimensions, { "oxide.tee_router.outcome" = metric_query.value })
      }
    }
  }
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
