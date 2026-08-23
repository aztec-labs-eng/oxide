
locals {
  alarm_prefix     = local.fleet_name
  alarm_topic      = data.aws_ssm_parameter.alarms_topic_arn.insecure_value
  fleet_metrics_ns = "Oxide"

  router_dimensions = {
    "service.name"                = "oxide-tee-router"
    "deployment.environment.name" = var.env_name
    "service.version"             = var.version_name
  }

  registrar_dimensions = {
    "service.name"                = "oxide-tee-registrar"
    "deployment.environment.name" = var.env_name
    "service.version"             = var.version_name
  }
}

resource "aws_cloudwatch_metric_alarm" "tee_routable" {
  alarm_name          = "${local.alarm_prefix}-tee-routable"
  alarm_description   = "No routable enclave or router telemetry; expected before fleet launch."
  namespace           = local.fleet_metrics_ns
  metric_name         = "oxide.tee_router.target.routable"
  dimensions          = local.router_dimensions
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 3
  threshold           = 1
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "breaching"

  actions_enabled = true
  alarm_actions   = [local.alarm_topic]
  ok_actions      = [local.alarm_topic]
}

resource "aws_cloudwatch_metric_alarm" "stale_discovery" {
  alarm_name          = "${local.alarm_prefix}-discovery-stale"
  alarm_description   = "Router Cloud Map refresh is stale for six poll intervals."
  namespace           = local.fleet_metrics_ns
  metric_name         = "oxide.tee_router.discovery.age"
  dimensions          = local.router_dimensions
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 3
  threshold           = 60
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"

  actions_enabled = true
  alarm_actions   = [local.alarm_topic]
  ok_actions      = [local.alarm_topic]
}

resource "aws_cloudwatch_metric_alarm" "registrar_errors" {
  alarm_name          = "${local.alarm_prefix}-registrar-errors"
  alarm_description   = "Registrar Lambda failing; launching instances will be ABANDONed and replaced, churning identities and gas."
  namespace           = "AWS/Lambda"
  metric_name         = "Errors"
  dimensions          = { FunctionName = aws_lambda_function.registrar.function_name }
  statistic           = "Sum"
  period              = 900
  evaluation_periods  = 1
  threshold           = 2
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"

  actions_enabled = true
  alarm_actions   = [local.alarm_topic]
  ok_actions      = [local.alarm_topic]
}

resource "aws_cloudwatch_metric_alarm" "alb_5xx" {
  alarm_name          = "${local.alarm_prefix}-alb-5xx"
  alarm_description   = "Sustained 5xx at the fleet edge (router errors / tee-unreachable bursts)."
  namespace           = "AWS/ApplicationELB"
  metric_name         = "HTTPCode_Target_5XX_Count"
  dimensions          = { LoadBalancer = aws_lb.fleet.arn_suffix }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 20
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"

  actions_enabled = true
  alarm_actions   = [local.alarm_topic]
  ok_actions      = [local.alarm_topic]
}

resource "aws_cloudwatch_metric_alarm" "fee_juice_low" {
  alarm_name          = "${local.alarm_prefix}-fee-juice-low"
  alarm_description   = "L2 fee payer balance is below its funding threshold."
  namespace           = local.fleet_metrics_ns
  metric_name         = "oxide.tee_registrar.fee_juice_balance"
  dimensions          = local.registrar_dimensions
  statistic           = "Minimum"
  period              = 300
  evaluation_periods  = 1
  threshold           = var.fee_juice_low_threshold
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "ignore"

  actions_enabled = true
  alarm_actions   = [local.alarm_topic]
  ok_actions      = [local.alarm_topic]
}

resource "aws_cloudwatch_metric_alarm" "below_floor" {
  alarm_name          = "${local.alarm_prefix}-below-floor"
  alarm_description   = "Fleet below its capacity floor for 90m — registrations are failing faster than replacements land."
  namespace           = "AWS/AutoScaling"
  metric_name         = "GroupInServiceInstances"
  dimensions          = { AutoScalingGroupName = aws_autoscaling_group.fleet.name }
  statistic           = "Minimum"
  period              = 300
  evaluation_periods  = 18
  threshold           = var.min_capacity
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "ignore"

  actions_enabled = true
  alarm_actions   = [local.alarm_topic]
  ok_actions      = [local.alarm_topic]
}
