# ---------- Relayer sanctions-screening alarms ----------

# These alarms watch the per-version relayer processes this substrate launches. They bind to the same
# dimension sets and the same WHERE filter as the relayer dashboard, so a collector change breaks the
# widget and the alarm together and is repaired in one place.
#
# Each alarm selects its metric with a Metrics Insights query, and the SQL aggregate replaces the
# alarm-level statistic. A query with a wrong metric name or a wrong dimension set returns an empty
# result rather than an error, and terraform validate cannot detect it. Confirm the binding with
# `aws cloudwatch list-metrics` after an apply — see the alarm drill in README.md.

# The threshold is not the signal. The age is the interval since the last completed download, so it goes
# below 0 only after a backward clock adjustment on the host. treat_missing_data = breaching is the whole
# alarm. A failed refresh stops the process, so the metric dies with the screener, and dead screening
# must never read as healthy silence.
#
# The query holds every version in one series, so this alarm reports that no relayer host in the
# deployment env reaches CloudWatch. It stays OK while one version of two still reports.
resource "aws_cloudwatch_metric_alarm" "relayer_sdn_screener_down" {
  alarm_name        = "oxide-relayer-sdn-screener-down-${var.deployment_env_name}"
  alarm_description = "No SDN list age arrives for the relayer in this environment. Either every relayer host is down, or the telemetry path to CloudWatch is down. The query holds all versions in one series, so one reporting version keeps this alarm OK. A failed OFAC list download stops a relayer by design, and so does any other fatal fault. If every relayer is down, no deposit sweep is screened. First, look at the collector heartbeat on the relayer dashboard. Then read the relayer host logs and restart the unit."

  comparison_operator = "LessThanThreshold"
  threshold           = 0
  evaluation_periods  = 1
  treat_missing_data  = "breaching"

  metric_query {
    id          = "age"
    expression  = local.relayer_alarm_mi.sdn_list_age
    period      = 300
    return_data = true
  }

  alarm_actions = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]
  ok_actions    = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]

  tags = var.tags
}

# Threshold 1, because a blocked SIPA that reaches CloudWatch is a sanctions match and is worth a look.
# notBreaching rather than ignore: blocked events are sparse, and ignore would hold the alarm in ALARM
# permanently after the first one.
#
# This alarm does not see every block. The awsemf exporter spends the first observation of a new counter
# series on the delta baseline, and one export carries one cumulative value, so every block before the
# first export of that series goes with the baseline. The relayer store holds the complete record.
resource "aws_cloudwatch_metric_alarm" "relayer_sipa_blocked" {
  alarm_name        = "oxide-relayer-sipa-blocked-${var.deployment_env_name}"
  alarm_description = "The relayer blocked a deposit sweep: a sanctioned address funded the SIPA or is its recovery address. This is a compliance event, not a fault. Record it. The SIPA is blocked in the relayer store with cause non_compliant. This alarm can miss a block, so read the relayer store for the complete record."

  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = 1
  evaluation_periods  = 1
  treat_missing_data  = "notBreaching"

  metric_query {
    id          = "blocked"
    expression  = local.relayer_alarm_mi.sipa_blocked
    period      = 300
    return_data = true
  }

  alarm_actions = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]
  ok_actions    = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]

  tags = var.tags
}

# An unscreenable sweep is a fault, not a compliance event: the screen cannot complete, so the relayer
# defers the work item and retries it after the sweep retry backoff. It gets its own outcome and its own
# alarm rather than blend into the transient defer reasons, which is why the query filters on the defer
# reason too.
resource "aws_cloudwatch_metric_alarm" "relayer_sipa_unscreenable" {
  alarm_name        = "oxide-relayer-sipa-unscreenable-${var.deployment_env_name}"
  alarm_description = "The relayer cannot screen a SIPA, so it defers the sweep and retries it after the sweep retry backoff, 30 seconds by default. Two faults reach this state: the store holds no discovery block for the SIPA, or the funder index holds no funder for it at or after the start of the lookback window. Deposits for that SIPA stop moving until an operator repairs the record. This is a fault, not a compliance event."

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
