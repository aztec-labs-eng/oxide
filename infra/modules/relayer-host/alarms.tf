# ---------- Relayer sanctions-screening alarms ----------

# These alarms watch the per-version relayer processes this substrate launches. They bind to the dimension
# sets and the WHERE filter that the relayer dashboard already defines.
resource "aws_cloudwatch_metric_alarm" "relayer_sdn_screener_down" {
  alarm_name        = "oxide-relayer-sdn-screener-down-${var.deployment_env_name}"
  alarm_description = "No SDN list age arrives for the relayer in this environment. Either every relayer host is down, or the telemetry path to CloudWatch is down. The query holds all versions in one series, so one reporting version keeps this alarm OK. A failed OFAC list download stops a relayer by design, and so does any other fatal fault. If every relayer is down, no deposit sweep is screened. First, look at the collector heartbeat on the relayer dashboard. Then read the relayer host logs and restart the unit. If the heartbeat is healthy and a relayer is running, check the host clock: the age is a clock subtraction, so a backward adjustment drives it below zero and also fires this alarm."

  comparison_operator = "LessThanThreshold"
  threshold           = 0
  evaluation_periods  = var.telemetry_missing_minutes
  datapoints_to_alarm = var.telemetry_missing_minutes
  treat_missing_data  = "breaching"

  metric_query {
    id          = "age"
    expression  = local.relayer_alarm_mi.sdn_list_age
    period      = 60
    return_data = true
  }

  alarm_actions = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]
  ok_actions    = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]

  tags = var.tags
}

# The relayer writes the block to its store before it writes this line, so the store is the complete record and
# the alarm is the notification. A log metric filter counts every matching line, with no delta baseline to spend,
# which a cumulative counter cannot do for the first block of a series.
resource "aws_cloudwatch_log_metric_filter" "relayer_sipa_blocked" {
  name           = "oxide-relayer-${var.deployment_env_name}-sipa-blocked"
  log_group_name = aws_cloudwatch_log_group.relayer.name
  pattern        = "\"deposit_sweep_blocked\""

  metric_transformation {
    name          = "SipaBlocked"
    namespace     = "Oxide/Relayer"
    value         = "1"
    unit          = "Count"
    default_value = 0
  }
}

resource "aws_cloudwatch_metric_alarm" "relayer_sipa_blocked" {
  alarm_name        = "oxide-relayer-sipa-blocked-${var.deployment_env_name}"
  alarm_description = "The relayer blocked a deposit sweep: a sanctioned address funded the SIPA or is its recovery address. This is a compliance event, not a fault. Record it. The SIPA is blocked in the relayer store with cause non_compliant. The relayer ships this line with the awslogs driver in non-blocking mode, so a long CloudWatch outage can still drop it. Read the relayer store for the complete record."

  namespace           = aws_cloudwatch_log_metric_filter.relayer_sipa_blocked.metric_transformation[0].namespace
  metric_name         = aws_cloudwatch_log_metric_filter.relayer_sipa_blocked.metric_transformation[0].name
  statistic           = "Sum"
  period              = 300
  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = 1
  evaluation_periods  = 1
  treat_missing_data  = "notBreaching"

  alarm_actions = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]
  ok_actions    = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]

  tags = var.tags
}

resource "aws_cloudwatch_metric_alarm" "relayer_sipa_unscreenable" {
  alarm_name        = "oxide-relayer-sipa-unscreenable-${var.deployment_env_name}"
  alarm_description = "The relayer cannot screen a SIPA, so it defers the sweep and retries it after the sweep retry backoff, 30 seconds by default. Two faults reach this state: the store holds no broadcast block for the SIPA, or the funder index holds no funder for it at or after the start of the lookback window. A relayer store written before the broadcast anchor landed holds no broadcast block for any SIPA, so every SIPA in it reaches this state until an operator repairs the rows. Deposits for that SIPA stop moving until an operator repairs the record. This is a fault, not a compliance event. First, read the relayer host logs for the SIPA, then inspect its rows in known_sipas and sipa_funders in the relayer store."

  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = 1
  evaluation_periods  = 1
  treat_missing_data  = "notBreaching"

  metric_query {
    id          = "unscreenable"
    expression  = local.relayer_alarm_mi.sipa_unscreenable
    period      = 300
    return_data = true
  }

  alarm_actions = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]
  ok_actions    = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]

  tags = var.tags
}
