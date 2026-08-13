# Version-scoped alarms on the router metrics, the registrar Lambda, the ALB, the version's fee payer,
# and the fleet's capacity floor. All publish to the deployment env's shared fleet topic.
#
# Missing-data policy: the router metrics flow continuously while any task lives, and the fee-juice
# gauge's last reading stands until a registrar runs again — keep the alarm's last state (`ignore`).
# Lambda Errors and ALB 5xx publish nothing when idle, so `ignore` would freeze an ALARM forever after
# one burst; those recover via `notBreaching`.

locals {
  alarm_prefix     = local.fleet_name
  alarm_topic      = data.aws_ssm_parameter.alarms_topic_arn.insecure_value
  fleet_metrics_ns = "Oxide/TeeFleet"

  version_dimensions = {
    DeploymentEnv = var.deployment_env_name
    Version       = var.version_name
  }
}

resource "aws_cloudwatch_metric_alarm" "unroutable" {
  alarm_name          = "${local.alarm_prefix}-unroutable"
  alarm_description   = "No healthy non-draining enclave in the fleet; round-robin requests fail no-tee-routable."
  namespace           = local.fleet_metrics_ns
  metric_name         = "RoutableTargets"
  dimensions          = local.version_dimensions
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 3
  threshold           = 1
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "ignore"

  actions_enabled = true
  alarm_actions   = [local.alarm_topic]
  ok_actions      = [local.alarm_topic]
}

resource "aws_cloudwatch_metric_alarm" "stale_discovery" {
  alarm_name          = "${local.alarm_prefix}-stale-discovery"
  alarm_description   = "A router task has not refreshed its Cloud Map view for 6+ poll intervals; it may route sealed calls at dead IPs."
  namespace           = local.fleet_metrics_ns
  metric_name         = "TargetsAgeSeconds"
  dimensions          = local.version_dimensions
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 3
  threshold           = 60
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "ignore"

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
  alarm_description   = "L2 fee payer (the version's operator account) fee juice below the funding threshold; L2 signer consumes will start failing."
  namespace           = local.fleet_metrics_ns
  metric_name         = "FeeJuiceBalance"
  dimensions          = local.version_dimensions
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

# 90 minutes of tolerance: longer than one full registration cycle including the launch-hook timeout,
# so a drain/re-up, a slow registration, or the gap between this apply and 04-register raising the
# floor does not page. Only sustained failure to hold the floor does.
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
