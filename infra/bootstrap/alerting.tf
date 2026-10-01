# Operational alerting for public user paths and Slack delivery.
#
# Existing service modules own alarms that understand their application signals. This file owns the two
# environment-wide concerns: probes from outside the workload and delivery of selected alarms to Slack, as critical
# or warning. Slack posts once when an alarm enters ALARM and once when it recovers. Each ALARM period gets its own
# thread: the recovery reads the time of the ALARM transition from previousState.timestamp.

locals {
  slack_alerting_enabled = var.slack_workspace_id != "" && var.slack_channel_id != ""
  dashboard_console_url  = "https://${var.region}.console.aws.amazon.com/cloudwatch/home?region=${var.region}#dashboards/dashboard/"
  resolver_dashboard_url = "${local.dashboard_console_url}oxide-resolver-${var.deployment_env_name}"
  tee_dashboard_url      = "${local.dashboard_console_url}oxide-tee-router-${var.deployment_env_name}"
  relayer_dashboard_url  = "${local.dashboard_console_url}oxide-relayer-${var.deployment_env_name}"
  observer_dashboard_url = "${local.dashboard_console_url}oxide-l1-observer-${var.deployment_env_name}"
  alarm_console_url      = "https://${var.region}.console.aws.amazon.com/cloudwatch/home?region=${var.region}#alarmsV2:alarm/"

  # One resolver gateway per runtime generation. `name` is the suffix of its alarm and dashboard names.
  resolver_gateways = {
    for generation, gateway in module.generation_gateway :
    generation => { gateway = gateway, name = "${var.deployment_env_name}-${generation}" }
  }

  resolver_alerts = merge([
    for generation, resolver in local.resolver_gateways : {
      "resolver_unavailable_${generation}" = {
        alarm_name_pattern = "oxide-resolver-gateway-unavailable-${resolver.name}"
        title              = "Resolver unavailable"
        impact             = "Users cannot resolve names or start the deposit flow."
        condition          = "The public resolver health path has failed its external check for ${var.alert_thresholds.public_endpoint_unavailable_minutes} minutes."
        dashboard_url      = "${local.dashboard_console_url}oxide-resolver-${resolver.name}"
        dashboard_label    = "resolver dashboard"
        first_step         = "Check CloudFront, API Gateway, the resolver Lambda, and its logs."
      }
      "resolver_failures_${generation}" = {
        alarm_name_pattern = "oxide-resolver-gateway-failed-requests-${resolver.name}"
        title              = "Resolver requests failing"
        impact             = "Several users received a resolver service failure."
        condition          = "At least ${var.alert_thresholds.resolver_failure_count} resolver requests failed because of a service or dependency fault within ${var.alert_thresholds.resolver_failure_window_minutes} minutes."
        dashboard_url      = "${local.dashboard_console_url}oxide-resolver-${resolver.name}"
        dashboard_label    = "resolver dashboard"
        first_step         = "Check resolver outcomes and logs for the failing dependency."
      }
      "resolver_slow_${generation}" = {
        alarm_name_pattern = "oxide-resolver-gateway-slow-${resolver.name}"
        title              = "Resolver requests near timeout"
        impact             = "Resolver requests are close to the 30-second API timeout."
        condition          = "The slowest resolve has exceeded ${var.alert_thresholds.resolver_slow_latency_ms / 1000} seconds in ${var.alert_thresholds.resolver_slow_duration_minutes / var.alert_thresholds.resolver_slow_window_minutes} of the last ${2 * var.alert_thresholds.resolver_slow_duration_minutes / var.alert_thresholds.resolver_slow_window_minutes} ${var.alert_thresholds.resolver_slow_window_minutes}-minute periods."
        dashboard_url      = "${local.dashboard_console_url}oxide-resolver-${resolver.name}"
        dashboard_label    = "resolver dashboard"
        first_step         = "Check proof duration, database latency, and Lambda concurrency."
      }
      "resolver_watcher_${generation}" = {
        alarm_name_pattern = "oxide-critical-resolver-watcher-stalled-${resolver.name}"
        title              = "Resolver watcher stopped"
        impact             = "Funded SIPAs are not being broadcast to L2."
        condition          = "No successful resolver watcher poll has been observed for ${var.alert_thresholds.watcher_stall_minutes} minutes, or its metric has been missing for ${var.alert_thresholds.watcher_missing_minutes} minutes."
        dashboard_url      = "${local.dashboard_console_url}oxide-resolver-${resolver.name}"
        dashboard_label    = "resolver dashboard"
        first_step         = "Check the collector heartbeat, watcher logs, L1 RPC, and resolver database."
      }
      "resolver_broadcasts_${generation}" = {
        alarm_name_pattern = "oxide-resolver-watcher-broadcast-failures-${resolver.name}"
        title              = "SIPA broadcasts failing"
        impact             = "Funded deposits remain pending before relayers can discover them."
        condition          = "At least ${var.alert_thresholds.watcher_broadcast_failure_count} SIPA broadcast or screening attempts failed within ${var.alert_thresholds.watcher_broadcast_failure_window_minutes} minutes."
        dashboard_url      = "${local.dashboard_console_url}oxide-resolver-${resolver.name}"
        dashboard_label    = "resolver dashboard"
        first_step         = "Check watcher logs, the L2 RPC, screening data, and the resolution record."
      }
    }
  ]...)

  # Resolver warnings, one set per runtime generation gateway, as for the critical resolver alerts.
  resolver_warning_alerts = merge([
    for generation, resolver in local.resolver_gateways : {
      "resolver_fee_juice_${generation}" = {
        alarm_name_pattern = "oxide-resolver-watcher-fee-juice-low-${resolver.name}"
        title              = "Resolver fee juice low"
        impact             = "SIPA broadcasts stop when the resolver's L2 account runs out of fee juice."
        condition          = "The resolver watcher fee juice balance is below its funding threshold."
        dashboard_url      = "${local.dashboard_console_url}oxide-resolver-${resolver.name}"
        dashboard_label    = "resolver dashboard"
        first_step         = "Fund the resolver L2 account with fee juice."
      }
      "resolver_lambda_errors_${generation}" = {
        alarm_name_pattern = "oxide-resolver-gateway-lambda-errors-${resolver.name}"
        title              = "Resolver Lambda errors"
        impact             = "The resolver Lambda returned an unhandled error."
        condition          = "At least ${var.alert_thresholds.resolver_lambda_error_count} Lambda errors within ${var.alert_thresholds.resolver_lambda_diagnostic_window_minutes} minutes."
        dashboard_url      = "${local.dashboard_console_url}oxide-resolver-${resolver.name}"
        dashboard_label    = "resolver dashboard"
        first_step         = "Read the resolver Lambda log group at the alarm time."
      }
      "rate_limiter_${generation}" = {
        alarm_name_pattern = "oxide-resolver-gateway-${resolver.name}-rate-limiter-unavailable"
        title              = "Resolver rate limiter unavailable"
        impact             = "The resolver refuses resolves while its rate-limiter store is unreachable."
        condition          = "The gateway reported an unreachable rate-limiter store."
        dashboard_url      = "${local.dashboard_console_url}oxide-resolver-${resolver.name}"
        dashboard_label    = "resolver dashboard"
        first_step         = "Check the resolver cache cluster and its AUTH token."
      }
    }
  ]...)

  critical_alerts = merge(
    {
      deployment_manifest = {
        alarm_name_pattern = "oxide-deployment-env-manifest-unavailable-${var.deployment_env_name}"
        title              = "Deployment manifest unavailable"
        impact             = "New app and relayer sessions cannot load the environment configuration."
        condition          = "The public manifest has failed its external content check for ${var.alert_thresholds.public_endpoint_unavailable_minutes} minutes."
        dashboard_url      = local.resolver_dashboard_url
        dashboard_label    = "resolver dashboard"
        first_step         = "Check the manifest response and its CloudFront distribution."
      }
      tee_unavailable = {
        alarm_name_pattern = "oxide-tee-${var.deployment_env_name}-*-tee-routable-critical"
        title              = "No routable TEE"
        impact             = "Transfers and withdrawals that need a TEE cannot continue."
        condition          = "A deployed version has reported no healthy, non-draining TEE for ${var.alert_thresholds.tee_unavailable_minutes} minutes."
        dashboard_url      = local.tee_dashboard_url
        dashboard_label    = "TEE dashboard"
        first_step         = "Check the affected version's router, Auto Scaling group, and collector heartbeat."
      }
      tee_failures = {
        alarm_name_pattern = "oxide-tee-${var.deployment_env_name}-*-alb-5xx"
        title              = "TEE requests failing"
        impact             = "Several requests reached the TEE fleet but returned a server error."
        condition          = "At least ${var.alert_thresholds.tee_failure_count} TEE target requests returned a 5xx response within ${var.alert_thresholds.tee_failure_window_minutes} minutes."
        dashboard_url      = local.tee_dashboard_url
        dashboard_label    = "TEE dashboard"
        first_step         = "Check target response outcomes, router logs, and TEE host health."
      }
      portal_frozen = {
        alarm_name_pattern = "oxide-l1-observer-portal-frozen-${var.deployment_env_name}"
        title              = "Portal frozen"
        impact             = "Deposits and withdrawals on the portal stop. Users can only take refunds."
        condition          = "A portal in the manifest reports $frozen() = true."
        dashboard_url      = local.observer_dashboard_url
        dashboard_label    = "L1 observer dashboard"
        first_step         = "Read the portal's Frozen event on L1 and check the canonical rollup in the Aztec Registry."
      }
      escrow_drop = {
        alarm_name_pattern = "oxide-l1-observer-escrow-drop-${var.deployment_env_name}"
        title              = "Portal escrow draining"
        impact             = "Escrowed tokens are leaving faster than the alarm threshold. This can be a drain."
        condition          = "Portal escrow fell by more than ${var.alert_thresholds.l1_observer_escrow_drop_tokens} tokens from one hour to the next, net of deposits."
        dashboard_url      = local.observer_dashboard_url
        dashboard_label    = "L1 observer dashboard"
        first_step         = "List the portal's recent WithdrawalOrRefund and Transfer events on L1 and compare them with the TEE router logs."
      }
      observer_stopped = {
        alarm_name_pattern = "oxide-l1-observer-stopped-${var.deployment_env_name}"
        title              = "L1 observer stopped"
        impact             = "The freeze, escrow and subsidy alarms cannot fire."
        condition          = "No escrow balance from the observer for ${var.alert_thresholds.l1_observer_missing_minutes} minutes."
        dashboard_url      = local.observer_dashboard_url
        dashboard_label    = "L1 observer dashboard"
        first_step         = "Read the observer Lambda log group, then check the L1 RPC."
      }
      l2_proven_tip_stale = {
        alarm_name_pattern = "oxide-l1-observer-l2-proven-tip-stale-${var.deployment_env_name}"
        title              = "L2 proven tip stale"
        impact             = "Users cannot claim withdrawals on L1 until the rollup proves new epochs."
        condition          = "The rollup of a deployment has not proven an epoch within its proof submission window, about 77 minutes on testnet, for 15 minutes."
        dashboard_url      = local.observer_dashboard_url
        dashboard_label    = "L1 observer dashboard"
        first_step         = "Check the observer dashboard, then the Aztec node of the label and the rollup's proving status."
      }
      withdrawals_unclaimed = {
        alarm_name_pattern = "oxide-l1-observer-withdrawals-unclaimed-${var.deployment_env_name}"
        title              = "Withdrawals unclaimed"
        impact             = "A user's funds are burned on L2 and not paid on L1."
        condition          = "A deployment has a proven L2 burn whose withdrawal is not claimed on L1 after the observer's stuck threshold (2 hours by default), for 15 minutes."
        dashboard_url      = local.observer_dashboard_url
        dashboard_label    = "L1 observer dashboard"
        first_step         = "Check the relayers that serve the label, then the withdrawal subsidy balance and the L1 gas price."
      }
      sipa_sweeps_unswept = {
        alarm_name_pattern = "oxide-l1-observer-sipa-sweeps-unswept-${var.deployment_env_name}"
        title              = "SIPAs unswept"
        impact             = "A user's deposit sits in a SIPA and is not credited on L2."
        condition          = "A deployment has a SIPA that still holds a deposit after the observer's stuck threshold from its sweep broadcast (1 hour by default), in 3 of the last 6 five-minute periods."
        dashboard_url      = local.observer_dashboard_url
        dashboard_label    = "L1 observer dashboard"
        first_step         = "Check the relayers that serve the label and their L1 operation outcomes, then the deposit subsidy balance."
      }
      telemetry_missing = {
        alarm_name_pattern = "oxide-otel-collector-heartbeat-${var.deployment_env_name}"
        title              = "Telemetry pipeline stopped"
        impact             = "Service dashboards and telemetry-based alerts can no longer be trusted."
        condition          = "No collector heartbeat has reached CloudWatch for ${var.alert_thresholds.collector_missing_minutes} minutes."
        dashboard_url      = local.tee_dashboard_url
        dashboard_label    = "TEE and telemetry dashboard"
        first_step         = "Check the collector ECS service, logs, and CloudWatch exporter permissions."
      }
    },
    local.resolver_alerts,
    var.deployment_env_name == "prod" ? {} : {
      labs_relayer = {
        alarm_name_pattern = "oxide-critical-labs-relayer-stopped-${var.deployment_env_name}"
        title              = "Labs relayer stopped"
        impact             = "Deposits and withdrawals in this test environment can remain pending."
        condition          = "No Labs relayer telemetry has been observed for ${var.alert_thresholds.labs_relayer_missing_minutes} minutes."
        dashboard_url      = local.relayer_dashboard_url
        dashboard_label    = "relayer dashboard"
        first_step         = "Check the collector heartbeat, relayer host, service unit, and logs."
      }
    },
  )

  # Each warning needs an operator action, and none fires on missing telemetry alone. bootstrap_alerting.test.ts
  # fails when an alarm that Terraform or the fleet scripts define is neither routed here nor listed as not posted.
  warning_alerts = merge(local.resolver_warning_alerts, {
    deposit_subsidy_low = {
      alarm_name_pattern = "oxide-l1-observer-deposit-subsidy-low-${var.deployment_env_name}"
      title              = "Deposit subsidy low"
      impact             = "Relayers lose the deposit sweep subsidy when the contract runs out, so sweeps can stop."
      condition          = "The deposit subsidy holds less than ${var.alert_thresholds.l1_observer_deposit_subsidy_low_tokens} tokens."
      dashboard_url      = local.observer_dashboard_url
      dashboard_label    = "L1 observer dashboard"
      first_step         = "Fund the deposit subsidy contract."
    }
    withdrawal_subsidy_low = {
      alarm_name_pattern = "oxide-l1-observer-withdrawal-subsidy-low-${var.deployment_env_name}"
      title              = "Withdrawal subsidy low"
      impact             = "Relayers lose the withdrawal and refund subsidy when the contract runs out."
      condition          = "The withdrawal subsidy holds less than ${var.alert_thresholds.l1_observer_withdrawal_subsidy_low_tokens} tokens."
      dashboard_url      = local.observer_dashboard_url
      dashboard_label    = "L1 observer dashboard"
      first_step         = "Fund the withdrawal subsidy contract."
    }
    fpc_funder_stuck = {
      alarm_name_pattern = "oxide-l1-observer-fpc-funder-stuck-${var.deployment_env_name}"
      title              = "FPC funder not converting"
      impact             = "The L2 ClaimFPC is not refilled, so new users can run out of paid L2 fees."
      condition          = "A profitable FPC conversion (bounty of at least ${var.alert_thresholds.l1_observer_fpc_funder_bounty_tokens} tokens) has gone untaken for ${var.alert_thresholds.l1_observer_fpc_funder_bounty_minutes} minutes."
      dashboard_url      = local.observer_dashboard_url
      dashboard_label    = "L1 observer dashboard"
      first_step         = "Check the relayer that calls swapAndDepositAsFeeJuice() and its ETH balance. Anyone can make the call by hand."
    }
    observer_errors = {
      alarm_name_pattern = "oxide-l1-observer-errors-${var.deployment_env_name}"
      title              = "L1 observer failing"
      impact             = "Failed observer runs publish no metrics."
      condition          = "At least ${var.alert_thresholds.l1_observer_error_count} observer Lambda errors within 15 minutes."
      dashboard_url      = local.observer_dashboard_url
      dashboard_label    = "L1 observer dashboard"
      first_step         = "Read the errors in the observer Lambda log group."
    }
    observer_check_failed = {
      alarm_name_pattern = "oxide-l1-observer-check-failed-${var.deployment_env_name}"
      title              = "L1 observer check failed"
      impact             = "An L2 check of the observer failed for a label or did not finish, so the alarms on its metrics are blind for that label."
      condition          = "At least ${var.alert_thresholds.l1_observer_check_failure_count} observer runs within ${var.alert_thresholds.l1_observer_check_failure_minutes} minutes had a failed L2 check."
      dashboard_url      = local.observer_dashboard_url
      dashboard_label    = "L1 observer dashboard"
      first_step         = "Read the observer log for the failed check, then check the Aztec node URL in the label's runtime state."
    }
    registrar_eth = {
      alarm_name_pattern = "oxide-tee-registrar-eth-low-${var.deployment_env_name}"
      title              = "TEE registrar ETH low"
      impact             = "New enclaves cannot register on L1 when the registrar key runs out of ETH."
      condition          = "The registrar key ETH balance is below its funding threshold."
      dashboard_url      = local.tee_dashboard_url
      dashboard_label    = "TEE dashboard"
      first_step         = "Send ETH to the registrar address."
    }
    tee_fee_juice = {
      alarm_name_pattern = "oxide-tee-${var.deployment_env_name}-*-fee-juice-low"
      title              = "TEE fee payer fee juice low"
      impact             = "L2 signer consumes fail when the version's operator account runs out of fee juice."
      condition          = "The version's L2 fee payer balance is below its funding threshold."
      dashboard_url      = local.tee_dashboard_url
      dashboard_label    = "TEE dashboard"
      first_step         = "Fund the version's L2 operator account with fee juice."
    }
    tee_registrar_errors = {
      alarm_name_pattern = "oxide-tee-${var.deployment_env_name}-*-registrar-errors"
      title              = "TEE registrar failing"
      impact             = "Launching enclave hosts are abandoned and replaced, which churns identities and gas. The fleet cannot grow while this lasts."
      condition          = "The version's registrar Lambda returned 2 or more errors within 15 minutes."
      dashboard_url      = local.tee_dashboard_url
      dashboard_label    = "TEE dashboard"
      first_step         = "Read the registrar Lambda logs and check the registrar ETH balance."
    }
    tee_below_floor = {
      alarm_name_pattern = "oxide-tee-${var.deployment_env_name}-*-below-floor"
      title              = "TEE fleet below its floor"
      impact             = "Fewer in-service enclave hosts than the configured floor, so the fleet has less capacity and redundancy."
      condition          = "The version's in-service instance count has been below the fleet floor for 90 minutes."
      dashboard_url      = local.tee_dashboard_url
      dashboard_label    = "TEE dashboard"
      first_step         = "Check the version's Auto Scaling group and the host boot logs."
    }
    relayer_screening_error = {
      alarm_name_pattern = "oxide-relayer-l1-operation-screening-error-${var.deployment_env_name}"
      title              = "Relayer screening failing"
      impact             = "The relayer cannot screen L1 operations, so it defers them."
      condition          = "The relayer reported screening errors."
      dashboard_url      = local.relayer_dashboard_url
      dashboard_label    = "relayer dashboard"
      first_step         = "Check the relayer logs for the Predicate policy call."
    }
    relayer_unprofitable = {
      alarm_name_pattern = "oxide-relayer-l1-operation-unprofitable-${var.deployment_env_name}"
      title              = "Relayer deferring L1 operations as unprofitable"
      impact             = "Relayers with the default settings do not execute these operations, so deposits can stay unswept."
      condition          = "The relayer deferred L1 operations as unprofitable for about 15 minutes."
      dashboard_url      = local.relayer_dashboard_url
      dashboard_label    = "relayer dashboard"
      first_step         = "Compare the payout and the minimum payout in the relayer logs, then check the L1 gas price and the deposit subsidy balance."
    }
  })

  # EventBridge does not escape the values it puts into the input template, so a quote in the alarm reason makes the
  # message invalid JSON and Amazon Q drops it. Add an alert here only after its reason has posted correctly.
  slack_alerts_with_reason = ["sipa_sweeps_unswept"]

  slack_alerts = merge(
    { for key, alert in local.critical_alerts : key => merge(alert, { severity = "critical", emoji = ":rotating_light:" }) },
    { for key, alert in local.warning_alerts : key => merge(alert, { severity = "warning", emoji = ":warning:" }) },
  )

  # EventBridge allows at most 30 wildcard rules per event bus, so only a pattern with "*" uses the wildcard matcher.
  slack_alarm_name_matchers = {
    for key, alert in local.slack_alerts : key => strcontains(alert.alarm_name_pattern, "*") ? jsonencode([{ wildcard = alert.alarm_name_pattern }]) : jsonencode([alert.alarm_name_pattern])
  }
}

check "slack_alerting_inputs" {
  assert {
    condition     = (var.slack_workspace_id == "") == (var.slack_channel_id == "")
    error_message = "Set slack_workspace_id and slack_channel_id together, or leave both empty."
  }
}

# Amazon Q Developer in chat applications still uses the Chatbot API and Terraform resource names. This is
# a notification-only configuration. The required role can read CloudWatch data to format alarm messages.
# It does not include Amazon Q or AWS CLI command permissions.
data "aws_iam_policy_document" "chatbot_assume" {
  count = local.slack_alerting_enabled ? 1 : 0

  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["chatbot.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "chatbot" {
  count = local.slack_alerting_enabled ? 1 : 0

  name               = "oxide-alerts-${var.deployment_env_name}"
  description        = "Notification-only delivery of Oxide alarms to Slack."
  assume_role_policy = data.aws_iam_policy_document.chatbot_assume[0].json
}

data "aws_iam_policy_document" "chatbot_notifications" {
  count = local.slack_alerting_enabled ? 1 : 0

  statement {
    sid = "FormatAlarmNotifications"
    actions = [
      "cloudwatch:Describe*",
      "cloudwatch:Get*",
      "cloudwatch:List*",
    ]
    resources = ["*"]
  }
}

resource "aws_iam_role_policy" "chatbot_notifications" {
  count = local.slack_alerting_enabled ? 1 : 0

  name   = "alarm-notifications"
  role   = aws_iam_role.chatbot[0].id
  policy = data.aws_iam_policy_document.chatbot_notifications[0].json
}

resource "aws_sns_topic" "critical_alerts" {
  count = local.slack_alerting_enabled ? 1 : 0

  # checkov:skip=CKV_AWS_26:Messages contain alarm names and public diagnostic links, not secrets.
  name = "oxide-critical-alerts-${var.deployment_env_name}"
}

data "aws_iam_policy_document" "critical_alerts_topic" {
  count = local.slack_alerting_enabled ? 1 : 0

  statement {
    sid       = "AllowAccountTopicManagement"
    effect    = "Allow"
    actions   = ["SNS:GetTopicAttributes", "SNS:SetTopicAttributes", "SNS:AddPermission", "SNS:RemovePermission", "SNS:DeleteTopic", "SNS:Subscribe", "SNS:ListSubscriptionsByTopic", "SNS:Publish"]
    resources = [aws_sns_topic.critical_alerts[0].arn]
    principals {
      type        = "AWS"
      identifiers = ["arn:aws:iam::${var.account_id}:root"]
    }
    condition {
      test     = "StringEquals"
      variable = "AWS:SourceOwner"
      values   = [var.account_id]
    }
  }

  statement {
    sid       = "AllowEventBridgePublish"
    effect    = "Allow"
    actions   = ["SNS:Publish"]
    resources = [aws_sns_topic.critical_alerts[0].arn]
    principals {
      type        = "Service"
      identifiers = ["events.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [var.account_id]
    }
    condition {
      test     = "ArnLike"
      variable = "aws:SourceArn"
      values   = ["arn:aws:events:${var.region}:${var.account_id}:rule/oxide-critical-${var.deployment_env_name}-*"]
    }
  }
}

resource "aws_sns_topic_policy" "critical_alerts" {
  count = local.slack_alerting_enabled ? 1 : 0

  arn    = aws_sns_topic.critical_alerts[0].arn
  policy = data.aws_iam_policy_document.critical_alerts_topic[0].json
}

resource "aws_chatbot_slack_channel_configuration" "alerts" {
  count = local.slack_alerting_enabled ? 1 : 0

  provider = aws.chat_notifications

  configuration_name          = "oxide-alerts-${var.deployment_env_name}"
  iam_role_arn                = aws_iam_role.chatbot[0].arn
  slack_team_id               = var.slack_workspace_id
  slack_channel_id            = var.slack_channel_id
  sns_topic_arns              = [aws_sns_topic.critical_alerts[0].arn, aws_sns_topic.budget.arn]
  logging_level               = "ERROR"
  user_authorization_required = true
  guardrail_policy_arns       = ["arn:aws:iam::aws:policy/CloudWatchReadOnlyAccess"]

  depends_on = [aws_sns_topic_policy.critical_alerts]
}

resource "aws_cloudwatch_event_rule" "critical_alarm" {
  for_each = local.slack_alerting_enabled ? local.slack_alerts : {}

  name        = "oxide-critical-${var.deployment_env_name}-${each.key}-alarm"
  description = "Send the ${each.value.title} ${each.value.severity} notification to Slack."
  event_pattern = jsonencode({
    source        = ["aws.cloudwatch"]
    "detail-type" = ["CloudWatch Alarm State Change"]
    detail = {
      alarmName = jsondecode(local.slack_alarm_name_matchers[each.key])
      state     = { value = ["ALARM"] }
    }
  })
}

resource "aws_cloudwatch_event_target" "critical_alarm" {
  for_each = local.slack_alerting_enabled ? local.slack_alerts : {}

  rule = aws_cloudwatch_event_rule.critical_alarm[each.key].name
  arn  = aws_sns_topic.critical_alerts[0].arn

  input_transformer {
    input_paths = merge(
      { alarm_name = "$.detail.alarmName", alarm_since = "$.detail.state.timestamp" },
      contains(local.slack_alerts_with_reason, each.key) ? { alarm_reason = "$.detail.state.reason" } : {},
    )
    input_template = replace(replace(jsonencode({
      version = "1.0"
      source  = "custom"
      content = {
        textType    = "client-markdown"
        title       = "${each.value.emoji} ${each.value.title} | ${var.deployment_env_name}"
        description = "${each.value.impact}\n\n*Condition:* ${each.value.condition}\n\n*Alarm:* `<alarm_name>`${contains(local.slack_alerts_with_reason, each.key) ? "\n\n*Reason:* <alarm_reason>" : ""}"
        nextSteps = [
          each.value.first_step,
          "<${each.value.dashboard_url}|Open ${each.value.dashboard_label}>",
          "<${local.alarm_console_url}<alarm_name>|Open this alarm>",
        ]
        keywords = [each.value.severity, var.deployment_env_name]
      }
      metadata = {
        threadId            = "<alarm_name>-<alarm_since>"
        summary             = "${each.value.title} is active"
        enableCustomActions = false
      }
    }), "\\u003c", "<"), "\\u003e", ">")
  }

  depends_on = [aws_sns_topic_policy.critical_alerts]
}

resource "aws_cloudwatch_event_rule" "critical_recovery" {
  for_each = local.slack_alerting_enabled ? local.slack_alerts : {}

  name        = "oxide-critical-${var.deployment_env_name}-${each.key}-recovery"
  description = "Send the ${each.value.title} recovery notification to Slack."
  event_pattern = jsonencode({
    source        = ["aws.cloudwatch"]
    "detail-type" = ["CloudWatch Alarm State Change"]
    detail = {
      alarmName     = jsondecode(local.slack_alarm_name_matchers[each.key])
      previousState = { value = ["ALARM"] }
      state         = { value = ["OK"] }
    }
  })
}

resource "aws_cloudwatch_event_target" "critical_recovery" {
  for_each = local.slack_alerting_enabled ? local.slack_alerts : {}

  rule = aws_cloudwatch_event_rule.critical_recovery[each.key].name
  arn  = aws_sns_topic.critical_alerts[0].arn

  input_transformer {
    input_paths = { alarm_name = "$.detail.alarmName", alarm_since = "$.detail.previousState.timestamp" }
    input_template = replace(replace(jsonencode({
      version = "1.0"
      source  = "custom"
      content = {
        textType    = "client-markdown"
        title       = ":white_check_mark: ${each.value.title} recovered | ${var.deployment_env_name}"
        description = "The ${each.value.severity} condition has cleared.\n\n*Alarm:* `<alarm_name>`"
        nextSteps = [
          "<${each.value.dashboard_url}|Open ${each.value.dashboard_label}>",
          "<${local.alarm_console_url}<alarm_name>|Open this alarm>",
        ]
        keywords = ["recovered", var.deployment_env_name]
      }
      metadata = {
        threadId            = "<alarm_name>-<alarm_since>"
        summary             = "${each.value.title} recovered"
        enableCustomActions = false
      }
    }), "\\u003c", "<"), "\\u003e", ">")
  }

  depends_on = [aws_sns_topic_policy.critical_alerts]
}

# Service metrics can disappear either because the service stopped or because the shared collector stopped.
# These composite alarms suppress the service-specific message when the collector alarm already explains the loss.
resource "aws_cloudwatch_composite_alarm" "resolver_watcher_stalled" {
  for_each = local.resolver_gateways

  alarm_name        = "oxide-critical-resolver-watcher-stalled-${each.value.name}"
  alarm_description = "No successful resolver watcher poll has been observed for ${var.alert_thresholds.watcher_stall_minutes} minutes while the telemetry collector remains healthy."
  alarm_rule = join(" ", [
    "(",
    "ALARM(\"oxide-resolver-watcher-stalled-${each.value.name}\")",
    "OR ALARM(\"oxide-resolver-watcher-telemetry-missing-${each.value.name}\")",
    ") AND OK(\"oxide-otel-collector-heartbeat-${var.deployment_env_name}\")",
  ])
  depends_on = [module.generation_gateway, module.otel_collector]
}

resource "aws_cloudwatch_composite_alarm" "labs_relayer_stopped" {
  count = var.deployment_env_name == "prod" ? 0 : 1

  alarm_name        = "oxide-critical-labs-relayer-stopped-${var.deployment_env_name}"
  alarm_description = "No Labs relayer telemetry has been observed for ${var.alert_thresholds.labs_relayer_missing_minutes} minutes while the telemetry collector remains healthy."
  alarm_rule = join(" ", [
    "ALARM(\"oxide-relayer-sdn-screener-down-${var.deployment_env_name}\")",
    "AND OK(\"oxide-otel-collector-heartbeat-${var.deployment_env_name}\")",
  ])
  depends_on = [module.relayer_host, module.otel_collector]
}

# Route 53 health checkers probe through CloudFront, the same public edge that users reach. The resolver
# match verifies that the route invokes working application code. It is intentionally a shallow health call;
# application alarms below and the existing rate-limiter alarm cover request-path dependency failures.
resource "aws_route53_health_check" "resolver_gateway" {
  for_each = local.resolver_gateways

  fqdn              = each.value.gateway.cloudfront_domain_name
  port              = 443
  type              = "HTTPS_STR_MATCH"
  resource_path     = "/health"
  search_string     = "\"status\":\"ok\""
  request_interval  = 30
  failure_threshold = 3
  enable_sni        = true

  tags = {
    Name = "oxide-resolver-gateway-${each.value.name}"
  }
}

# A status-only check would accept an empty or unrelated object. Match the schema marker near the start of
# the manifest so missing, inaccessible, and obviously corrupt documents all page.
resource "aws_route53_health_check" "deployment_env_manifest" {
  fqdn              = module.deployment_env_manifest_bucket.cloudfront_domain_name
  port              = 443
  type              = "HTTPS_STR_MATCH"
  resource_path     = "/${local.deployment_env_manifest_key}"
  search_string     = "\"schemaVersion\": \"${local.deployment_env_manifest_schema}\""
  request_interval  = 30
  failure_threshold = 3
  enable_sni        = true

  tags = {
    Name = "oxide-deployment-env-manifest-${var.deployment_env_name}"
  }
}

resource "aws_cloudwatch_metric_alarm" "resolver_gateway_unavailable" {
  for_each = local.resolver_gateways

  alarm_name        = "oxide-resolver-gateway-unavailable-${each.value.name}"
  alarm_description = "The public resolver health path has failed its external check for ${var.alert_thresholds.public_endpoint_unavailable_minutes} minutes. Users cannot resolve names or start the deposit flow."
  namespace         = "AWS/Route53"
  metric_name       = "HealthCheckStatus"
  dimensions        = { HealthCheckId = aws_route53_health_check.resolver_gateway[each.key].id }

  statistic           = "Minimum"
  period              = 60
  evaluation_periods  = var.alert_thresholds.public_endpoint_unavailable_minutes
  datapoints_to_alarm = var.alert_thresholds.public_endpoint_unavailable_minutes
  comparison_operator = "LessThanThreshold"
  threshold           = 1
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.resolver_budget.arn]
  ok_actions          = [aws_sns_topic.resolver_budget.arn]
}

resource "aws_cloudwatch_metric_alarm" "deployment_env_manifest_unavailable" {
  alarm_name        = "oxide-deployment-env-manifest-unavailable-${var.deployment_env_name}"
  alarm_description = "The public deployment environment manifest has failed its external content check for ${var.alert_thresholds.public_endpoint_unavailable_minutes} minutes. New app and relayer sessions cannot load the environment configuration."
  namespace         = "AWS/Route53"
  metric_name       = "HealthCheckStatus"
  dimensions        = { HealthCheckId = aws_route53_health_check.deployment_env_manifest.id }

  statistic           = "Minimum"
  period              = 60
  evaluation_periods  = var.alert_thresholds.public_endpoint_unavailable_minutes
  datapoints_to_alarm = var.alert_thresholds.public_endpoint_unavailable_minutes
  comparison_operator = "LessThanThreshold"
  threshold           = 1
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.resolver_budget.arn]
  ok_actions          = [aws_sns_topic.resolver_budget.arn]
}

# These AWS-owned metrics remain available if the custom telemetry exporter is the failing component. The
# external health check supplies steady low-volume traffic, so a hard outage cannot hide behind missing data.
# The errors alarm fires on one bad window and clears after 30 quiet minutes, so an ongoing fault stays one Slack thread.
resource "aws_cloudwatch_metric_alarm" "resolver_gateway_lambda_errors" {
  for_each = local.resolver_gateways

  alarm_name        = "oxide-resolver-gateway-lambda-errors-${each.value.name}"
  alarm_description = "The resolver Lambda returned an unhandled error. Read its CloudWatch log group and correlate the timestamp with the resolver dashboard."
  namespace         = "AWS/Lambda"
  metric_name       = "Errors"
  dimensions        = { FunctionName = each.value.gateway.function_name }

  statistic           = "Sum"
  period              = var.alert_thresholds.resolver_lambda_diagnostic_window_minutes * 60
  evaluation_periods  = 2
  datapoints_to_alarm = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = var.alert_thresholds.resolver_lambda_error_count
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.resolver_budget.arn]
  ok_actions          = [aws_sns_topic.resolver_budget.arn]
}

resource "aws_cloudwatch_metric_alarm" "resolver_gateway_throttled" {
  for_each = local.resolver_gateways

  alarm_name        = "oxide-resolver-gateway-throttled-${each.value.name}"
  alarm_description = "The resolver Lambda exhausted its concurrency and throttled requests. Check traffic, reserved concurrency, API Gateway throttling, and resolver duration."
  namespace         = "AWS/Lambda"
  metric_name       = "Throttles"
  dimensions        = { FunctionName = each.value.gateway.function_name }

  statistic           = "Sum"
  period              = var.alert_thresholds.resolver_lambda_diagnostic_window_minutes * 60
  evaluation_periods  = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = var.alert_thresholds.resolver_lambda_throttle_count
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.resolver_budget.arn]
  ok_actions          = [aws_sns_topic.resolver_budget.arn]
}

# The resolver's own duration metric leaves out the /health probes, which reach API Gateway uncached and would
# otherwise set the request count and pull the percentile down. Metrics Insights offers MAX, not p95, so the alarm
# needs a slow resolve in most windows of the duration, and it clears only after the rest of the lookback is quiet.
resource "aws_cloudwatch_metric_alarm" "resolver_gateway_slow" {
  for_each = local.resolver_gateways

  alarm_name        = "oxide-resolver-gateway-slow-${each.value.name}"
  alarm_description = "The slowest resolve has exceeded ${var.alert_thresholds.resolver_slow_latency_ms / 1000} seconds in ${var.alert_thresholds.resolver_slow_duration_minutes / var.alert_thresholds.resolver_slow_window_minutes} of the last ${2 * var.alert_thresholds.resolver_slow_duration_minutes / var.alert_thresholds.resolver_slow_window_minutes} ${var.alert_thresholds.resolver_slow_window_minutes}-minute periods. The API timeout is 30 seconds."

  metric_query {
    id          = "slowest"
    expression  = "SELECT MAX(\"oxide.resolver.resolve.duration\") FROM SCHEMA(\"Oxide\", \"deployment.environment.name\", \"oxide.resolver.outcome\", \"service.name\", \"service.version\") WHERE \"service.name\" = 'oxide-resolver-gateway' AND \"deployment.environment.name\" = '${each.value.name}'"
    period      = var.alert_thresholds.resolver_slow_window_minutes * 60
    return_data = true
  }

  evaluation_periods  = 2 * var.alert_thresholds.resolver_slow_duration_minutes / var.alert_thresholds.resolver_slow_window_minutes
  datapoints_to_alarm = var.alert_thresholds.resolver_slow_duration_minutes / var.alert_thresholds.resolver_slow_window_minutes
  comparison_operator = "GreaterThanThreshold"
  threshold           = var.alert_thresholds.resolver_slow_latency_ms / 1000
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.resolver_budget.arn]
  ok_actions          = [aws_sns_topic.resolver_budget.arn]
}
