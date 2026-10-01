# Version-scoped alarms on the registrar Lambda, the ALB and the version's fee payer. The
# tee-routable and below-floor alarms belong to the approve-pcr0 phase: they page on an empty fleet, so they
# exist only after the floor is raised (yarn-project/scripts/src/fleet/fleet_infra.ts).
#
# Missing-data policy: the fee-juice gauge's last reading stands until a registrar runs again, so
# that alarm keeps its last state (`ignore`). Lambda Errors and ALB 5xx publish nothing when idle, so
# `ignore` would freeze an ALARM after one burst; those recover through `notBreaching`.

locals {
  alarm_prefix = "oxide-tee-${var.deployment_env}-${var.version_name}"
  alarm_topic  = local.fleet["alarms-topic-arn"]

  router_dims = {
    "service.name"                = "oxide-tee-router"
    "deployment.environment.name" = var.deployment_env
    "service.version"             = var.version_name
  }
  registrar_dims = {
    "service.name"                = "oxide-tee-registrar"
    "deployment.environment.name" = var.deployment_env
    "service.version"             = var.version_name
  }
}

resource "aws_cloudwatch_metric_alarm" "registrar_errors" {
  depends_on          = [terraform_data.ownership]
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
  actions_enabled     = true
  alarm_actions       = [local.alarm_topic]
  ok_actions          = [local.alarm_topic]
}

# Fires on one bad window and clears after six quiet windows, so an ongoing fault with light traffic stays one Slack thread.
resource "aws_cloudwatch_metric_alarm" "alb_5xx" {
  depends_on          = [terraform_data.ownership]
  alarm_name          = "${local.alarm_prefix}-alb-5xx"
  alarm_description   = "Sustained 5xx at the fleet edge (router errors / tee-unreachable bursts)."
  namespace           = "AWS/ApplicationELB"
  metric_name         = "HTTPCode_Target_5XX_Count"
  dimensions          = { LoadBalancer = aws_lb.fleet.arn_suffix }
  statistic           = "Sum"
  period              = tonumber(local.fleet["alert-tee-failure-window-minutes"]) * 60
  evaluation_periods  = 6
  datapoints_to_alarm = 1
  threshold           = tonumber(local.fleet["alert-tee-failure-count"])
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  actions_enabled     = true
  alarm_actions       = [local.alarm_topic]
  ok_actions          = [local.alarm_topic]
}

resource "aws_cloudwatch_metric_alarm" "discovery_stale" {
  depends_on          = [terraform_data.ownership]
  alarm_name          = "${local.alarm_prefix}-discovery-stale"
  alarm_description   = "A router task has not refreshed its Cloud Map view for 6+ poll intervals; it may route sealed calls at dead IPs. First response: read the router logs for discovery errors and check Cloud Map API health."
  namespace           = "Oxide"
  metric_name         = "oxide.tee_router.discovery.age"
  dimensions          = local.router_dims
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 3
  threshold           = 60
  comparison_operator = "GreaterThanThreshold"
  # Absent telemetry pages through the tee-routable alarm (breaching); notBreaching here avoids a
  # second page for the same outage.
  treat_missing_data = "notBreaching"
  actions_enabled    = true
  alarm_actions      = [local.alarm_topic]
  ok_actions         = [local.alarm_topic]
}

resource "aws_cloudwatch_metric_alarm" "fee_juice_low" {
  depends_on          = [terraform_data.ownership]
  alarm_name          = "${local.alarm_prefix}-fee-juice-low"
  alarm_description   = "L2 fee payer (the version's operator account) fee juice below the funding threshold; L2 signer consumes will start failing."
  namespace           = "Oxide"
  metric_name         = "oxide.tee_registrar.fee_juice_balance"
  dimensions          = local.registrar_dims
  statistic           = "Minimum"
  period              = 300
  evaluation_periods  = 1
  threshold           = var.fee_juice_low_threshold
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "ignore"
  actions_enabled     = true
  alarm_actions       = [local.alarm_topic]
  ok_actions          = [local.alarm_topic]
}
