locals {
  alarm_actions = [data.aws_ssm_parameter.alerts_topic.insecure_value]
  probe_dimensions = { for probe in keys(local.probes) : probe => {
    "service.name"                = "oxide-probes"
    "deployment.environment.name" = var.deployment_env
    "oxide.probe.name"            = probe
  } }
}

# A run that fails keeps the alarm active until a later run passes. A skip records no result.
resource "aws_cloudwatch_metric_alarm" "probe_failed" {
  for_each          = local.probes
  alarm_name        = "oxide-probe-failed-${var.deployment_env}-${each.key}"
  alarm_description = "The ${each.key} probe failed ${each.value.failed_runs} time(s) in a row or did not finish in ${each.value.timeout_seconds} seconds. A real zk.money flow does not work on this environment. Read the probe log group /oxide/probes/${var.deployment_env}: it names the portal, the step, and the error."
  namespace         = "Oxide"
  metric_name       = "oxide.probe.success"
  dimensions        = local.probe_dimensions[each.key]

  statistic           = "Minimum"
  period              = each.value.failure_period
  evaluation_periods  = each.value.failed_runs
  datapoints_to_alarm = each.value.failed_runs
  comparison_operator = "LessThanThreshold"
  threshold           = 1
  treat_missing_data  = "ignore"

  alarm_actions = local.alarm_actions
  ok_actions    = local.alarm_actions
}

# Only missing data breaches: a task that cannot start, a crash, and a broken metrics path all stop the last run time.
resource "aws_cloudwatch_metric_alarm" "probe_missing" {
  for_each          = local.probes
  alarm_name        = "oxide-probe-missing-${var.deployment_env}-${each.key}"
  alarm_description = "The ${each.key} probe has not reported a run for ${each.value.missing_hours} hours. First check the stopped tasks of the ECS cluster ${local.name}, then the probe log group /oxide/probes/${var.deployment_env}."
  namespace         = "Oxide"
  metric_name       = "oxide.probe.last_run"
  dimensions        = local.probe_dimensions[each.key]

  statistic           = "SampleCount"
  period              = 3600
  evaluation_periods  = each.value.missing_hours
  datapoints_to_alarm = each.value.missing_hours
  comparison_operator = "LessThanThreshold"
  threshold           = 0
  treat_missing_data  = "breaching"

  alarm_actions = local.alarm_actions
  ok_actions    = local.alarm_actions
}
