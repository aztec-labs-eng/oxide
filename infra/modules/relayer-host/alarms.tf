# ---------- Relayer sanctions-screening alarms ----------

# These alarms watch the per-version relayer processes this substrate launches. They bind to the dimension
# sets and the WHERE filter that the relayer dashboard already defines.
resource "aws_cloudwatch_metric_alarm" "relayer_sdn_screener_down" {
  alarm_name        = "oxide-relayer-sdn-screener-down-${var.deployment_env_name}"
  alarm_description = "No SDN list age arrives for the relayer in this environment. Either every relayer host is down, or the telemetry path to CloudWatch is down. The query holds all versions in one series, so one reporting version keeps this alarm OK. A failed OFAC list download stops a relayer by design, and so does any other fatal fault. If every relayer is down, no L1 operation (deposit sweeps included) is screened or executed. First, look at the collector heartbeat on the relayer dashboard. Then read the relayer host logs and restart the unit. If the heartbeat is healthy and a relayer is running, check the host clock: the age is a clock subtraction, so a backward adjustment drives it below zero and also fires this alarm."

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

resource "aws_cloudwatch_metric_alarm" "relayer_l1_operation_blocked" {
  alarm_name        = "oxide-relayer-l1-operation-blocked-${var.deployment_env_name}"
  alarm_description = "The relayer blocked an L1 operation: a sanctioned address is a party of its simulated execution. This is a compliance event, not a fault. Record it. The operation is blocked in the relayer store (pending_l1_operations, status blocked) and the relayer log names the listed addresses. This alarm can miss a block, so read the relayer store for the complete record."

  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = 1
  evaluation_periods  = 1
  treat_missing_data  = "notBreaching"

  metric_query {
    id          = "blocked"
    expression  = local.relayer_alarm_mi.l1_operation_blocked
    period      = 300
    return_data = true
  }

  alarm_actions = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]
  ok_actions    = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]

  tags = var.tags
}

# Fires on one bad window and clears after 30 quiet minutes, so an ongoing fault stays one Slack thread.
resource "aws_cloudwatch_metric_alarm" "relayer_l1_operation_screening_error" {
  alarm_name        = "oxide-relayer-l1-operation-screening-error-${var.deployment_env_name}"
  alarm_description = "The relayer cannot complete the screen of an L1 operation, so it defers the operation and retries it after the L1 operations retry backoff, 30 seconds by default. The Predicate policy call is the usual cause. That operation (a deposit sweep, usually) stops moving until the screen answers. This is a fault, not a compliance event. First, read the relayer host logs for the operation, then inspect its row in pending_l1_operations in the relayer store."

  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = 1
  evaluation_periods  = 6
  datapoints_to_alarm = 1
  treat_missing_data  = "notBreaching"

  metric_query {
    id          = "screening_error"
    expression  = local.relayer_alarm_mi.l1_operation_screening_error
    period      = 300
    return_data = true
  }

  alarm_actions = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]
  ok_actions    = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]

  tags = var.tags
}

# Needs 3 of 4 bad windows, so a brief gas spike clears and a sustained stretch stays one Slack thread.
# A relayer that runs with --allow-unprofitable never defers as unprofitable, so this alarm has no data for it.
resource "aws_cloudwatch_metric_alarm" "relayer_l1_operation_unprofitable" {
  alarm_name        = "oxide-relayer-l1-operation-unprofitable-${var.deployment_env_name}"
  alarm_description = "The relayer keeps deferring L1 operations as unprofitable: the payout of each one is less than its gas cost at the fee ceiling. The relayer checks each one again after the L1 operations retry backoff, 30 seconds by default. A relayer with the default settings does not execute these operations (deposit sweeps, usually), so the deposit is not credited on L2 until a relayer that accepts the loss executes it. In prod, the Labs relayer runs with submission disabled and reports this metric. It uses the default profit settings. First, read the relayer host logs: each deferral gives the payout and the minimum payout. Then check the L1 gas price and the deposit subsidy balance."

  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = 1
  evaluation_periods  = 4
  datapoints_to_alarm = 3
  treat_missing_data  = "notBreaching"

  metric_query {
    id          = "unprofitable"
    expression  = local.relayer_alarm_mi.l1_operation_unprofitable
    period      = 300
    return_data = true
  }

  alarm_actions = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]
  ok_actions    = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]

  tags = var.tags
}
