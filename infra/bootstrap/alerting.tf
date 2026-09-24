# Operational alerting for public user paths and Slack delivery.
#
# Existing service modules own alarms that understand their application signals. This file owns the two
# environment-wide concerns: probes from outside the workload and delivery of every alarm to Slack, as critical
# or warning. Composite inputs are the only exception: their composite posts instead.

locals {
  slack_alerting_enabled = var.slack_workspace_id != "" && var.slack_channel_id != ""
  resolver_dashboard_url = "https://${var.region}.console.aws.amazon.com/cloudwatch/home?region=${var.region}#dashboards/dashboard/oxide-resolver-${var.deployment_env_name}"
  tee_dashboard_url      = "https://${var.region}.console.aws.amazon.com/cloudwatch/home?region=${var.region}#dashboards/dashboard/oxide-tee-router-${var.deployment_env_name}"
  observer_dashboard_url = "https://${var.region}.console.aws.amazon.com/cloudwatch/home?region=${var.region}#dashboards/dashboard/oxide-l1-observer-${var.deployment_env_name}"
  relayer_dashboard_url  = "https://${var.region}.console.aws.amazon.com/cloudwatch/home?region=${var.region}#dashboards/dashboard/oxide-relayer-${var.deployment_env_name}"
  alarm_console_url      = "https://${var.region}.console.aws.amazon.com/cloudwatch/home?region=${var.region}#alarmsV2:alarm/"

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
      resolver_unavailable = {
        alarm_name_pattern = "oxide-resolver-gateway-unavailable-${var.deployment_env_name}"
        title              = "Resolver unavailable"
        impact             = "Users cannot resolve names or start the deposit flow."
        condition          = "The public resolver health path has failed its external check for ${var.alert_thresholds.public_endpoint_unavailable_minutes} minutes."
        dashboard_url      = local.resolver_dashboard_url
        dashboard_label    = "resolver dashboard"
        first_step         = "Check CloudFront, API Gateway, the resolver Lambda, and its logs."
      }
      resolver_failures = {
        alarm_name_pattern = "oxide-resolver-gateway-failed-requests-${var.deployment_env_name}"
        title              = "Resolver requests failing"
        impact             = "Several users received a resolver service failure."
        condition          = "At least ${var.alert_thresholds.resolver_failure_count} resolver requests failed because of a service or dependency fault within ${var.alert_thresholds.resolver_failure_window_minutes} minutes."
        dashboard_url      = local.resolver_dashboard_url
        dashboard_label    = "resolver dashboard"
        first_step         = "Check resolver outcomes and logs for the failing dependency."
      }
      resolver_slow = {
        alarm_name_pattern = "oxide-resolver-gateway-slow-${var.deployment_env_name}"
        title              = "Resolver requests near timeout"
        impact             = "Resolver requests are close to the 30-second API timeout."
        condition          = "Resolver p95 latency has exceeded ${var.alert_thresholds.resolver_slow_latency_ms / 1000} seconds for ${var.alert_thresholds.resolver_slow_duration_minutes} minutes, with at least ${var.alert_thresholds.resolver_slow_min_requests} requests in each ${var.alert_thresholds.resolver_slow_window_minutes}-minute period."
        dashboard_url      = local.resolver_dashboard_url
        dashboard_label    = "resolver dashboard"
        first_step         = "Check proof duration, database latency, and Lambda concurrency."
      }
      resolver_watcher = {
        alarm_name_pattern = "oxide-critical-resolver-watcher-stalled-${var.deployment_env_name}"
        title              = "Resolver watcher stopped"
        impact             = "Funded SIPAs are not being broadcast to L2."
        condition          = "No successful resolver watcher poll has been observed for ${var.alert_thresholds.watcher_stall_minutes} minutes, or its metric has been missing for ${var.alert_thresholds.watcher_missing_minutes} minutes."
        dashboard_url      = local.resolver_dashboard_url
        dashboard_label    = "resolver dashboard"
        first_step         = "Check the collector heartbeat, watcher logs, L1 RPC, and resolver database."
      }
      resolver_broadcasts = {
        alarm_name_pattern = "oxide-resolver-watcher-broadcast-failures-${var.deployment_env_name}"
        title              = "SIPA broadcasts failing"
        impact             = "Funded deposits remain pending before relayers can discover them."
        condition          = "At least ${var.alert_thresholds.watcher_broadcast_failure_count} SIPA broadcast or screening attempts failed within ${var.alert_thresholds.watcher_broadcast_failure_window_minutes} minutes."
        dashboard_url      = local.resolver_dashboard_url
        dashboard_label    = "resolver dashboard"
        first_step         = "Check watcher logs, the L2 RPC, screening data, and the resolution record."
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
        condition          = "An observed portal reports $frozen() = true."
        dashboard_url      = local.observer_dashboard_url
        dashboard_label    = "L1 observer dashboard"
        first_step         = "Read the portal's Frozen event on L1 and check the canonical rollup in the Aztec Registry."
      }
      portal_outflow = {
        alarm_name_pattern = "oxide-l1-observer-portal-outflow-${var.deployment_env_name}"
        title              = "Portal escrow draining"
        impact             = "Escrowed tokens are leaving a portal faster than the alarm threshold. This can be a drain."
        condition          = "More than ${var.alert_thresholds.l1_observer_net_outflow_tokens} tokens left one portal, net of deposits, within about one hour."
        dashboard_url      = local.observer_dashboard_url
        dashboard_label    = "L1 observer dashboard"
        first_step         = "List the portal's recent WithdrawalOrRefund and Transfer events on L1 and compare them with the TEE router logs."
      }
      observer_stale = {
        alarm_name_pattern = "oxide-l1-observer-stale-${var.deployment_env_name}"
        title              = "L1 observer stale"
        impact             = "The freeze, outflow and balance alarms cannot fire while the observer is stale."
        condition          = "No observer report for ${var.alert_thresholds.l1_observer_missing_minutes} minutes, or a finalized block older than ${var.alert_thresholds.l1_observer_finalized_age_minutes} minutes."
        dashboard_url      = local.observer_dashboard_url
        dashboard_label    = "L1 observer dashboard"
        first_step         = "Read the observer log group, then check the L1 RPC."
      }
      deposit_unswept = {
        alarm_name_pattern = "oxide-resolver-watcher-unswept-${var.deployment_env_name}"
        title              = "Deposit not swept"
        impact             = "A user's deposit is funded and broadcast but no relayer has swept it into the portal."
        condition          = "A broadcast SIPA still holds its deposit ${var.alert_thresholds.unswept_deposit_minutes} minutes after funding."
        dashboard_url      = local.resolver_dashboard_url
        dashboard_label    = "resolver dashboard"
        first_step         = "Read the watcher log for 'broadcast finalized but not swept', then check that a relayer is executing L1 operations."
      }
      withdrawal_unexecuted = {
        alarm_name_pattern = "oxide-resolver-withdrawal-unexecuted-${var.deployment_env_name}"
        title              = "Withdrawal not executed"
        impact             = "A user's withdrawal is burned on L2 but has not settled on L1."
        condition          = "A broadcast withdrawal has not settled for ${var.alert_thresholds.unexecuted_withdrawal_minutes} minutes."
        dashboard_url      = local.resolver_dashboard_url
        dashboard_label    = "resolver dashboard"
        first_step         = "Check the proving alarm, then check that a relayer is executing L1 operations."
      }
      swap_unexecuted = {
        alarm_name_pattern = "oxide-resolver-swap-unexecuted-${var.deployment_env_name}"
        title              = "Swap not executed"
        impact             = "A swap-on-withdraw escrow may hold a user's funds."
        condition          = "A swap operation has not settled for ${var.alert_thresholds.unexecuted_swap_minutes} minutes."
        dashboard_url      = local.resolver_dashboard_url
        dashboard_label    = "resolver dashboard"
        first_step         = "Check the escrow balance on L1 and whether its withdrawal settled."
      }
      foreign_tee = {
        alarm_name_pattern = "oxide-l1-observer-foreign-tee-${var.deployment_env_name}"
        title              = "Unknown TEE registered"
        impact             = "A portal now accepts withdrawal signatures from a key that our registrar did not register."
        condition          = "A TEEAdded event came from a sender other than the manifest registrar address."
        dashboard_url      = local.observer_dashboard_url
        dashboard_label    = "L1 observer dashboard"
        first_step         = "Find the TEEAdded transaction on L1 and confirm whether the enclave belongs to our fleet."
      }
      pcr0_approved = {
        alarm_name_pattern = "oxide-l1-observer-pcr0-approved-${var.deployment_env_name}"
        title              = "Enclave image approved"
        impact             = "A portal allow-listed a new enclave image. After renounce, nobody should be able to do this."
        condition          = "A TEEPcr0Approved event was emitted by an observed portal."
        dashboard_url      = local.observer_dashboard_url
        dashboard_label    = "L1 observer dashboard"
        first_step         = "Find the TEEPcr0Approved transaction on L1."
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

  # Every other alarm also posts to the channel, as a warning. bootstrap_alerting.test.ts fails when an alarm that
  # Terraform or the fleet scripts define matches no pattern here or in critical_alerts.
  warning_alerts = merge(
    {
      resolver_fee_juice = {
        alarm_name_pattern = "oxide-resolver-watcher-fee-juice-low-${var.deployment_env_name}"
        title              = "Resolver fee juice low"
        impact             = "SIPA broadcasts stop when the resolver's L2 account runs out of fee juice."
        condition          = "The resolver watcher fee juice balance is below its funding threshold."
        dashboard_url      = local.resolver_dashboard_url
        dashboard_label    = "resolver dashboard"
        first_step         = "Fund the resolver L2 account with fee juice."
      }
      resolver_sdn = {
        alarm_name_pattern = "oxide-resolver-watcher-sdn-screener-down-${var.deployment_env_name}"
        title              = "Resolver sanctions screening down"
        impact             = "The watcher cannot screen SIPA funders, so funded deposits stay pending."
        condition          = "No SDN list age has reached CloudWatch from the resolver watcher."
        dashboard_url      = local.resolver_dashboard_url
        dashboard_label    = "resolver dashboard"
        first_step         = "Check the watcher logs for the SDN list download."
      }
      sipa_blocked = {
        alarm_name_pattern = "oxide-resolver-watcher-sipa-blocked-${var.deployment_env_name}"
        title              = "SIPA blocked by screening"
        impact             = "A sanctioned address funded a SIPA or is its recovery address. This is a compliance event, not a fault."
        condition          = "The resolver watcher blocked a SIPA resolution."
        dashboard_url      = local.resolver_dashboard_url
        dashboard_label    = "resolver dashboard"
        first_step         = "Record the event. Read the watcher logs for the SIPA."
      }
      resolver_lambda_errors = {
        alarm_name_pattern = "oxide-resolver-gateway-lambda-errors-${var.deployment_env_name}"
        title              = "Resolver Lambda errors"
        impact             = "The resolver Lambda returned an unhandled error."
        condition          = "At least ${var.alert_thresholds.resolver_lambda_error_count} Lambda errors within ${var.alert_thresholds.resolver_lambda_diagnostic_window_minutes} minutes."
        dashboard_url      = local.resolver_dashboard_url
        dashboard_label    = "resolver dashboard"
        first_step         = "Read the resolver Lambda log group at the alarm time."
      }
      resolver_throttled = {
        alarm_name_pattern = "oxide-resolver-gateway-throttled-${var.deployment_env_name}"
        title              = "Resolver Lambda throttled"
        impact             = "The resolver Lambda ran out of concurrency and rejected requests."
        condition          = "At least ${var.alert_thresholds.resolver_lambda_throttle_count} throttles within ${var.alert_thresholds.resolver_lambda_diagnostic_window_minutes} minutes."
        dashboard_url      = local.resolver_dashboard_url
        dashboard_label    = "resolver dashboard"
        first_step         = "Check traffic, reserved concurrency, and resolver duration."
      }
      rate_limiter = {
        alarm_name_pattern = "oxide-${local.resolver_gateway_name}-rate-limiter-unavailable"
        title              = "Resolver rate limiter unavailable"
        impact             = "The resolver refuses resolves while its rate-limiter store is unreachable."
        condition          = "The gateway reported an unreachable rate-limiter store."
        dashboard_url      = local.resolver_dashboard_url
        dashboard_label    = "resolver dashboard"
        first_step         = "Check the resolver cache cluster and its AUTH token."
      }
      deposit_subsidy_low = {
        alarm_name_pattern = "oxide-l1-observer-deposit-subsidy-low-${var.deployment_env_name}"
        title              = "Deposit subsidy low"
        impact             = "Relayers lose the deposit sweep subsidy when the contract runs out."
        condition          = "A current deposit subsidy contract holds less than ${var.alert_thresholds.l1_observer_subsidy_low_tokens} tokens."
        dashboard_url      = local.observer_dashboard_url
        dashboard_label    = "L1 observer dashboard"
        first_step         = "Fund the deposit subsidy contract of the affected portal."
      }
      withdrawal_subsidy_low = {
        alarm_name_pattern = "oxide-l1-observer-withdrawal-subsidy-low-${var.deployment_env_name}"
        title              = "Withdrawal subsidy low"
        impact             = "Relayers lose the withdrawal and refund subsidy when the contract runs out."
        condition          = "A current withdrawal subsidy contract holds less than ${var.alert_thresholds.l1_observer_subsidy_low_tokens} tokens."
        dashboard_url      = local.observer_dashboard_url
        dashboard_label    = "L1 observer dashboard"
        first_step         = "Fund the withdrawal subsidy contract of the affected portal."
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
      admin_change = {
        alarm_name_pattern = "oxide-l1-observer-admin-change-${var.deployment_env_name}"
        title              = "Contract admin change"
        impact             = "An owner or admin setting changed on an Oxide contract."
        condition          = "An ownership, registry, SIPA factory, deposit subsidy, paymaster or subsidy defund event occurred."
        dashboard_url      = local.observer_dashboard_url
        dashboard_label    = "L1 observer dashboard"
        first_step         = "Confirm that the team made the change."
      }
      proving_stalled = {
        alarm_name_pattern = "oxide-l1-observer-proving-stalled-${var.deployment_env_name}"
        title              = "Rollup proving stalled"
        impact             = "Withdrawals wait for a proven checkpoint."
        condition          = "No proven-checkpoint advance for ${var.alert_thresholds.l1_observer_proven_stall_minutes} minutes."
        dashboard_url      = local.observer_dashboard_url
        dashboard_label    = "L1 observer dashboard"
        first_step         = "Check the Aztec prover and the rollup's proven checkpoint on L1."
      }
      fpc_unfunded = {
        alarm_name_pattern = "oxide-l1-observer-fpc-unfunded-${var.deployment_env_name}"
        title              = "FPC funding overdue"
        impact             = "No caller is bridging fee juice to the FPC, so its L2 balance can run out."
        condition          = "A funder offered a caller bounty for ${var.alert_thresholds.l1_observer_fpc_unfunded_hours} hours without a Funded event."
        dashboard_url      = local.observer_dashboard_url
        dashboard_label    = "L1 observer dashboard"
        first_step         = "Check the funder bounty and call swapToFeeJuiceAndDeposit if it is profitable."
      }
      operation_unverified = {
        alarm_name_pattern = "oxide-resolver-operation-unverified-${var.deployment_env_name}"
        title              = "L1 operation not trackable"
        impact             = "The monitor recorded an operation it cannot track, so it can be stuck without an alarm."
        condition          = "The node no longer held the operation's tx, or its withdrawal message was ambiguous."
        dashboard_url      = local.resolver_dashboard_url
        dashboard_label    = "resolver dashboard"
        first_step         = "Read the operation monitor log for the L2 tx hash and check it by hand."
      }
      operation_monitor_stale = {
        alarm_name_pattern = "oxide-resolver-operation-monitor-stale-${var.deployment_env_name}"
        title              = "L1 operation monitor stale"
        impact             = "The withdrawal and swap alarms cannot fire."
        condition          = "No completed monitor cycle for ${var.alert_thresholds.operation_monitor_stale_minutes} minutes."
        dashboard_url      = local.resolver_dashboard_url
        dashboard_label    = "resolver dashboard"
        first_step         = "Read the operation monitor log on the watcher host, then check the Aztec node and the L1 RPC."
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
        impact             = "Launching enclave hosts are abandoned and replaced, which churns identities and gas."
        condition          = "The version's registrar Lambda returned errors."
        dashboard_url      = local.tee_dashboard_url
        dashboard_label    = "TEE dashboard"
        first_step         = "Read the registrar Lambda logs and check the registrar ETH balance."
      }
      tee_discovery_stale = {
        alarm_name_pattern = "oxide-tee-${var.deployment_env_name}-*-discovery-stale"
        title              = "TEE router discovery stale"
        impact             = "A router may send calls to enclave hosts that no longer exist."
        condition          = "A router task has not refreshed its Cloud Map view for 6 or more poll intervals."
        dashboard_url      = local.tee_dashboard_url
        dashboard_label    = "TEE dashboard"
        first_step         = "Read the router logs for discovery errors and check Cloud Map API health."
      }
      tee_below_floor = {
        alarm_name_pattern = "oxide-tee-${var.deployment_env_name}-*-below-floor"
        title              = "TEE fleet below its floor"
        impact             = "Fewer healthy enclaves than the configured floor, so the fleet has less capacity and redundancy."
        condition          = "The version's routable enclave count is below the fleet floor."
        dashboard_url      = local.tee_dashboard_url
        dashboard_label    = "TEE dashboard"
        first_step         = "Check the version's Auto Scaling group and the host boot logs."
      }
      tee_routable = {
        alarm_name_pattern = "oxide-tee-${var.deployment_env_name}-*-tee-routable"
        title              = "No routable TEE"
        impact             = "A version has no routable enclave. This is expected for a short time during a redeploy of that version."
        condition          = "The version's routable enclave count dropped to zero."
        dashboard_url      = local.tee_dashboard_url
        dashboard_label    = "TEE dashboard"
        first_step         = "If no redeploy is running, check the version's router and Auto Scaling group."
      }
    },
    var.deployment_env_name == "prod" ? {} : {
      relayer_operation_blocked = {
        alarm_name_pattern = "oxide-relayer-l1-operation-blocked-${var.deployment_env_name}"
        title              = "Relayer blocked an L1 operation"
        impact             = "A sanctioned address is a party of an L1 operation. This is a compliance event, not a fault."
        condition          = "The Labs relayer blocked an L1 operation after screening."
        dashboard_url      = local.relayer_dashboard_url
        dashboard_label    = "relayer dashboard"
        first_step         = "Record the event. Read the relayer logs for the operation."
      }
      relayer_screening_error = {
        alarm_name_pattern = "oxide-relayer-l1-operation-screening-error-${var.deployment_env_name}"
        title              = "Relayer screening failing"
        impact             = "The Labs relayer cannot screen L1 operations, so it defers them."
        condition          = "The Labs relayer reported screening errors."
        dashboard_url      = local.relayer_dashboard_url
        dashboard_label    = "relayer dashboard"
        first_step         = "Check the relayer logs for the Predicate policy call."
      }
    },
  )

  slack_alerts = merge(
    { for key, alert in local.critical_alerts : key => merge(alert, { severity = "critical", emoji = ":rotating_light:" }) },
    { for key, alert in local.warning_alerts : key => merge(alert, { severity = "warning", emoji = ":warning:" }) },
  )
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
      alarmName = [{ wildcard = each.value.alarm_name_pattern }]
      state     = { value = ["ALARM"] }
    }
  })
}

resource "aws_cloudwatch_event_target" "critical_alarm" {
  for_each = local.slack_alerting_enabled ? local.slack_alerts : {}

  rule = aws_cloudwatch_event_rule.critical_alarm[each.key].name
  arn  = aws_sns_topic.critical_alerts[0].arn

  input_transformer {
    input_paths = { alarm_name = "$.detail.alarmName" }
    input_template = replace(replace(jsonencode({
      version = "1.0"
      source  = "custom"
      content = {
        textType    = "client-markdown"
        title       = "${each.value.emoji} ${each.value.title} | ${var.deployment_env_name}"
        description = "${each.value.impact}\n\n*Condition:* ${each.value.condition}\n\n*Alarm:* `<alarm_name>`"
        nextSteps = [
          each.value.first_step,
          "<${each.value.dashboard_url}|Open ${each.value.dashboard_label}>",
          "<${local.alarm_console_url}<alarm_name>|Open this alarm>",
        ]
        keywords = [each.value.severity, var.deployment_env_name]
      }
      metadata = {
        threadId            = "<alarm_name>"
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
      alarmName     = [{ wildcard = each.value.alarm_name_pattern }]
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
    input_paths = { alarm_name = "$.detail.alarmName" }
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
        threadId            = "<alarm_name>"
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
  alarm_name        = "oxide-critical-resolver-watcher-stalled-${var.deployment_env_name}"
  alarm_description = "No successful resolver watcher poll has been observed for ${var.alert_thresholds.watcher_stall_minutes} minutes while the telemetry collector remains healthy."
  alarm_rule = join(" ", [
    "(",
    "ALARM(\"oxide-resolver-watcher-stalled-${var.deployment_env_name}\")",
    "OR ALARM(\"oxide-resolver-watcher-telemetry-missing-${var.deployment_env_name}\")",
    ") AND OK(\"oxide-otel-collector-heartbeat-${var.deployment_env_name}\")",
  ])
  depends_on = [module.resolver_gateway, module.otel_collector]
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
  fqdn              = module.resolver_gateway.cloudfront_domain_name
  port              = 443
  type              = "HTTPS_STR_MATCH"
  resource_path     = "/health"
  search_string     = "\"status\":\"ok\""
  request_interval  = 30
  failure_threshold = 3
  enable_sni        = true

  tags = {
    Name = "oxide-resolver-gateway-${var.deployment_env_name}"
  }
}

# A status-only check would accept an empty or unrelated object. Match the schema marker near the start of
# the manifest so missing, inaccessible, and obviously corrupt documents all page. The path and marker follow the
# document that deploys publish (`<deployment-env>.v4.json`, schema 4).
resource "aws_route53_health_check" "deployment_env_manifest" {
  fqdn              = module.deployment_env_manifest_bucket.cloudfront_domain_name
  port              = 443
  type              = "HTTPS_STR_MATCH"
  resource_path     = "/${var.deployment_env_name}.v4.json"
  search_string     = "\"schemaVersion\": \"4\""
  request_interval  = 30
  failure_threshold = 3
  enable_sni        = true

  tags = {
    Name = "oxide-deployment-env-manifest-${var.deployment_env_name}"
  }
}

resource "aws_cloudwatch_metric_alarm" "resolver_gateway_unavailable" {
  alarm_name        = "oxide-resolver-gateway-unavailable-${var.deployment_env_name}"
  alarm_description = "The public resolver health path has failed its external check for ${var.alert_thresholds.public_endpoint_unavailable_minutes} minutes. Users cannot resolve names or start the deposit flow."
  namespace         = "AWS/Route53"
  metric_name       = "HealthCheckStatus"
  dimensions        = { HealthCheckId = aws_route53_health_check.resolver_gateway.id }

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
resource "aws_cloudwatch_metric_alarm" "resolver_gateway_lambda_errors" {
  alarm_name        = "oxide-resolver-gateway-lambda-errors-${var.deployment_env_name}"
  alarm_description = "The resolver Lambda returned an unhandled error. Read its CloudWatch log group and correlate the timestamp with the resolver dashboard."
  namespace         = "AWS/Lambda"
  metric_name       = "Errors"
  dimensions        = { FunctionName = module.resolver_gateway.function_name }

  statistic           = "Sum"
  period              = var.alert_thresholds.resolver_lambda_diagnostic_window_minutes * 60
  evaluation_periods  = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = var.alert_thresholds.resolver_lambda_error_count
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.resolver_budget.arn]
  ok_actions          = [aws_sns_topic.resolver_budget.arn]
}

resource "aws_cloudwatch_metric_alarm" "resolver_gateway_throttled" {
  alarm_name        = "oxide-resolver-gateway-throttled-${var.deployment_env_name}"
  alarm_description = "The resolver Lambda exhausted its concurrency and throttled requests. Check traffic, reserved concurrency, API Gateway throttling, and resolver duration."
  namespace         = "AWS/Lambda"
  metric_name       = "Throttles"
  dimensions        = { FunctionName = module.resolver_gateway.function_name }

  statistic           = "Sum"
  period              = var.alert_thresholds.resolver_lambda_diagnostic_window_minutes * 60
  evaluation_periods  = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = var.alert_thresholds.resolver_lambda_throttle_count
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.resolver_budget.arn]
  ok_actions          = [aws_sns_topic.resolver_budget.arn]
}

resource "aws_cloudwatch_metric_alarm" "resolver_gateway_slow" {
  alarm_name        = "oxide-resolver-gateway-slow-${var.deployment_env_name}"
  alarm_description = "Resolver API p95 latency has exceeded ${var.alert_thresholds.resolver_slow_latency_ms / 1000} seconds for ${var.alert_thresholds.resolver_slow_duration_minutes} minutes, with at least ${var.alert_thresholds.resolver_slow_min_requests} requests in each ${var.alert_thresholds.resolver_slow_window_minutes}-minute period. The API timeout is 30 seconds."

  metric_query {
    id          = "slow"
    expression  = "IF(requests >= ${var.alert_thresholds.resolver_slow_min_requests}, latency, 0)"
    label       = "p95 latency when request count is at least ${var.alert_thresholds.resolver_slow_min_requests}"
    return_data = true
  }

  metric_query {
    id          = "latency"
    return_data = false

    metric {
      namespace   = "AWS/ApiGateway"
      metric_name = "Latency"
      dimensions = {
        ApiId = module.resolver_gateway.api_id
        Stage = "$default"
      }
      period = var.alert_thresholds.resolver_slow_window_minutes * 60
      stat   = "p95"
    }
  }

  metric_query {
    id          = "requests"
    return_data = false

    metric {
      namespace   = "AWS/ApiGateway"
      metric_name = "Count"
      dimensions = {
        ApiId = module.resolver_gateway.api_id
        Stage = "$default"
      }
      period = var.alert_thresholds.resolver_slow_window_minutes * 60
      stat   = "Sum"
    }
  }

  evaluation_periods  = var.alert_thresholds.resolver_slow_duration_minutes / var.alert_thresholds.resolver_slow_window_minutes
  datapoints_to_alarm = var.alert_thresholds.resolver_slow_duration_minutes / var.alert_thresholds.resolver_slow_window_minutes
  comparison_operator = "GreaterThanThreshold"
  threshold           = var.alert_thresholds.resolver_slow_latency_ms
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.resolver_budget.arn]
  ok_actions          = [aws_sns_topic.resolver_budget.arn]
}
