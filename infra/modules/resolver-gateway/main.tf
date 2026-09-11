terraform {
  required_version = ">= 1.5.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.40, < 7.0"
    }
  }
}

# Public front and alarms for resolver-service: the CloudFront distribution that terminates TLS for the ENS CCIP
# gateway, the log group the service ships container logs to, and the resolver's alarm set.
#
# The service itself runs on the shared deployment-env service host, staged over SSM by
# deploy/deployment-env-services-stage.sh. CloudFront is the only source the host SG admits on the service port.

locals {
  service_name = "oxide-${var.name}"
  # The group the host's docker awslogs driver writes to. Owned here so retention is set rather than
  # left to never-expire on the driver's first create.
  log_group = "/oxide/${var.deployment_env_name}/resolver-service"
}

# ---------- Logs + rate-limiter outage alarm ----------
#
# Pre-created so the retention policy is owned here rather than defaulting to never-expire on the driver's
# first create.

resource "aws_cloudwatch_log_group" "this" {
  # checkov:skip=CKV_AWS_158:Resolver logs carry no key material or user data (name hashes and SIPA addresses are public on-chain), so the default AWS-managed key is sufficient.
  name              = local.log_group
  retention_in_days = var.log_retention_days
  tags              = var.tags
}

# Fail-closed means a cache blip and a persistent misconfiguration (bad AUTH token, wrong endpoint) look identical from
# the outside: every resolve 503s. This makes both visible.
resource "aws_cloudwatch_log_metric_filter" "rate_limiter_unavailable" {
  name           = "${local.service_name}-rate-limiter-unavailable"
  log_group_name = aws_cloudwatch_log_group.this.name
  pattern        = "\"rate limiter unavailable\""

  metric_transformation {
    name      = "RateLimiterUnavailable"
    namespace = "Oxide/ResolverGateway"
    value     = "1"
    unit      = "Count"
    # Absent data must read as zero, otherwise the alarm sits in INSUFFICIENT_DATA whenever the gateway is healthy.
    default_value = 0
  }
}

resource "aws_cloudwatch_metric_alarm" "rate_limiter_unavailable" {
  alarm_name        = "${local.service_name}-rate-limiter-unavailable"
  alarm_description = "The resolver gateway is refusing resolves because the rate-limiter store is unreachable (cache maintenance, or a persistent misconfiguration such as a stale AUTH token)."

  namespace           = aws_cloudwatch_log_metric_filter.rate_limiter_unavailable.metric_transformation[0].namespace
  metric_name         = aws_cloudwatch_log_metric_filter.rate_limiter_unavailable.metric_transformation[0].name
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = var.rate_limiter_alarm_threshold
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"

  alarm_actions = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]
  ok_actions    = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]

  tags = var.tags
}

resource "aws_cloudwatch_metric_alarm" "resolver_gateway_failed_requests" {
  alarm_name        = "oxide-resolver-gateway-failed-requests-${var.deployment_env_name}"
  alarm_description = "The resolver returned a service failure to a user. The alarm excludes invalid, unknown-name, nonce-exhausted, and intentionally rate-limited requests. Use the resolver outcome dashboard and Lambda logs to identify the dependency or proof failure."

  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = var.failed_request_threshold
  evaluation_periods  = 1
  treat_missing_data  = "notBreaching"

  metric_query {
    id          = "failures"
    expression  = local.resolver_alarm_mi.failed_resolves
    period      = var.failed_request_window_minutes * 60
    return_data = true
  }

  alarm_actions = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]
  ok_actions    = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]

  tags = var.tags
}

# ---------- Resolver watcher alarms ----------

# The watcher is a systemd unit on the shared service host, not part of this gateway. Its alarms live here
# because they bind to the dimension sets and the WHERE filter that the resolver dashboard already defines.
resource "aws_cloudwatch_metric_alarm" "resolver_watcher_stalled" {
  alarm_name        = "oxide-resolver-watcher-stalled-${var.deployment_env_name}"
  alarm_description = "The resolver watcher has not completed an L1 poll within the allowed age. Funded SIPAs will not broadcast to L2. Check the collector heartbeat, then the watcher host logs, L1 RPC, and database."

  comparison_operator = "GreaterThanThreshold"
  threshold           = var.watcher_stall_threshold_seconds
  evaluation_periods  = 1
  datapoints_to_alarm = 1
  treat_missing_data  = "notBreaching"

  metric_query {
    id          = "age"
    expression  = local.resolver_alarm_mi.watcher_age
    period      = 60
    return_data = true
  }

  alarm_actions = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]
  ok_actions    = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]

  tags = var.tags
}

# The age alarm above detects a live process whose poll is stuck. This second alarm detects a stopped process.
# The bootstrap combines them and suppresses the service-specific alert when the shared collector is also down.
resource "aws_cloudwatch_metric_alarm" "resolver_watcher_telemetry_missing" {
  alarm_name        = "oxide-resolver-watcher-telemetry-missing-${var.deployment_env_name}"
  alarm_description = "No resolver watcher age metric has reached CloudWatch for ${var.watcher_telemetry_missing_minutes} minutes."

  comparison_operator = "LessThanThreshold"
  threshold           = 0
  evaluation_periods  = var.watcher_telemetry_missing_minutes
  datapoints_to_alarm = var.watcher_telemetry_missing_minutes
  treat_missing_data  = "breaching"

  metric_query {
    id          = "age"
    expression  = local.resolver_alarm_mi.watcher_age
    period      = 60
    return_data = true
  }

  tags = var.tags
}

resource "aws_cloudwatch_metric_alarm" "resolver_watcher_sdn_screener_down" {
  alarm_name        = "oxide-resolver-watcher-sdn-screener-down-${var.deployment_env_name}"
  alarm_description = "No SDN list age arrives for the resolver watcher. Either every watcher is down, or the telemetry path to CloudWatch is down. The query holds all versions in one series, so one reporting version keeps this alarm OK. A failed OFAC list download stops the watcher by design, and so does any other fatal fault. If every watcher is down, no SIPA is screened. First, look at the collector heartbeat on the resolver dashboard: a flat line means the metrics pipeline is down, not the watcher. Then read the ${local.watcher_log_group} log group and restart the unit. If the heartbeat is healthy and the watcher is running, check the host clock: the age is a clock subtraction, so a backward adjustment drives it below zero and also fires this alarm."

  comparison_operator = "LessThanThreshold"
  threshold           = 0
  evaluation_periods  = 1
  treat_missing_data  = "breaching"

  metric_query {
    id          = "age"
    expression  = local.resolver_alarm_mi.sdn_list_age
    period      = 300
    return_data = true
  }

  alarm_actions = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]
  ok_actions    = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]

  tags = var.tags
}

resource "aws_cloudwatch_metric_alarm" "resolver_watcher_broadcast_failures" {
  alarm_name        = "oxide-resolver-watcher-broadcast-failures-${var.deployment_env_name}"
  alarm_description = "The resolver failed to broadcast a funded SIPA or could not screen it. The deposit stays pending. Read the watcher logs, then check the L2 RPC, screening data, and the resolution-store record."

  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = var.watcher_broadcast_failure_threshold
  evaluation_periods  = 1
  treat_missing_data  = "notBreaching"

  metric_query {
    id          = "failures"
    expression  = local.resolver_alarm_mi.broadcast_failures
    period      = var.watcher_broadcast_failure_window_minutes * 60
    return_data = true
  }

  alarm_actions = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]
  ok_actions    = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]

  tags = var.tags
}

resource "aws_cloudwatch_metric_alarm" "resolver_watcher_fee_juice_low" {
  alarm_name        = "oxide-resolver-watcher-fee-juice-low-${var.deployment_env_name}"
  alarm_description = "The resolver watcher Fee Juice balance is below the funding threshold. SIPA broadcasts will stop when the balance is exhausted."

  comparison_operator = "LessThanThreshold"
  threshold           = var.fee_juice_low_threshold
  evaluation_periods  = 1
  treat_missing_data  = "notBreaching"

  metric_query {
    id          = "balance"
    expression  = local.resolver_alarm_mi.fee_juice
    period      = 300
    return_data = true
  }

  alarm_actions = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]
  ok_actions    = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]

  tags = var.tags
}

resource "aws_cloudwatch_metric_alarm" "resolver_watcher_sipa_blocked" {
  alarm_name        = "oxide-resolver-watcher-sipa-blocked-${var.deployment_env_name}"
  alarm_description = "The resolver watcher blocked a SIPA resolution: a sanctioned address funded the SIPA or is its recovery address. This is a compliance event, not a fault. Record it. The SIPA stays blocked in the resolution store. This alarm can miss a block, so read the resolution store for the complete record."

  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = 1
  evaluation_periods  = 1
  treat_missing_data  = "notBreaching"

  metric_query {
    id          = "blocked"
    expression  = local.resolver_alarm_mi.sipa_blocked
    period      = 300
    return_data = true
  }

  alarm_actions = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]
  ok_actions    = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]

  tags = var.tags
}
