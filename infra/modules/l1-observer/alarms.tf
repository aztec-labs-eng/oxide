# ---------- L1 observer alarms ----------

# The observer runs every 5 minutes and records every gauge once per run, so each alarm uses 5-minute periods.
# Metrics Insights queries aggregate over portal labels, so one alarm covers every portal, including a portal
# that the manifest dropped while it still holds funds.
locals {
  observer_where         = "WHERE \"service.name\" = 'oxide-l1-observer' AND \"deployment.environment.name\" = '${var.deployment_env_name}'"
  observer_dims_base     = "\"deployment.environment.name\", \"service.name\", \"service.version\""
  observer_dims_label    = "\"deployment.environment.name\", \"oxide.l1_observer.portal_label\", \"service.name\""
  observer_dims_token    = "\"deployment.environment.name\", \"oxide.l1_observer.portal_label\", \"oxide.l1_observer.token_symbol\", \"service.name\""
  observer_alarm_actions = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]

  observer_alarm_mi = {
    portal_frozen      = "SELECT MAX(\"oxide.l1_observer.portal.is_frozen\") FROM SCHEMA(\"Oxide\", ${local.observer_dims_label}) ${local.observer_where}"
    net_outflow        = "SELECT MAX(\"oxide.l1_observer.portal.net_outflow\") FROM SCHEMA(\"Oxide\", ${local.observer_dims_token}) ${local.observer_where}"
    deposit_subsidy    = "SELECT MIN(\"oxide.l1_observer.portal.deposit_subsidy.balance\") FROM SCHEMA(\"Oxide\", ${local.observer_dims_token}) ${local.observer_where}"
    withdrawal_subsidy = "SELECT MIN(\"oxide.l1_observer.portal.withdrawal_subsidy.balance\") FROM SCHEMA(\"Oxide\", ${local.observer_dims_token}) ${local.observer_where}"
    finalized_age      = "SELECT MAX(\"oxide.l1_observer.finalized_block.age\") FROM SCHEMA(\"Oxide\", ${local.observer_dims_base}) ${local.observer_where}"
    proven_age         = "SELECT MAX(\"oxide.l1_observer.rollup.proven_age\") FROM SCHEMA(\"Oxide\", ${local.observer_dims_base}) ${local.observer_where}"
    fpc_unfunded_age   = "SELECT MAX(\"oxide.l1_observer.fpc_funder.unfunded_age\") FROM SCHEMA(\"Oxide\", ${local.observer_dims_base}) ${local.observer_where}"
    foreign_tee        = "SELECT SUM(\"oxide.l1_observer.protocol_event.count\") FROM SCHEMA(\"Oxide\", ${local.observer_dims_event}) ${local.observer_where} AND \"oxide.l1_observer.event\" = 'tee_added_other'"
    pcr0_approved      = "SELECT SUM(\"oxide.l1_observer.protocol_event.count\") FROM SCHEMA(\"Oxide\", ${local.observer_dims_event}) ${local.observer_where} AND \"oxide.l1_observer.event\" = 'tee_pcr0_approved'"
    admin_change       = "SELECT SUM(\"oxide.l1_observer.protocol_event.count\") FROM SCHEMA(\"Oxide\", ${local.observer_dims_event}) ${local.observer_where} AND ${join(" AND ", [for kind in local.observer_routine_events : "\"oxide.l1_observer.event\" != '${kind}'"])}"
  }

  observer_dims_event = "\"deployment.environment.name\", \"oxide.l1_observer.event\", \"service.name\""

  # Event kinds that are normal operation or have their own alarm. Every other kind is an admin change.
  observer_routine_events = [
    "tee_added_registrar",
    "tee_added_unverified",
    "tee_added_other",
    "tee_pcr0_approved",
    "portal_frozen",
    "swap_escrow_executed",
    "swap_escrow_recovered",
    "fpc_funded",
  ]
}

resource "aws_cloudwatch_metric_alarm" "portal_frozen" {
  alarm_name        = "oxide-l1-observer-portal-frozen-${var.deployment_env_name}"
  alarm_description = "An observed portal is frozen. Deposits and withdrawals stop, and users can only take refunds from the frozen snapshot. The owner freeze is uncallable after renounce, so a freeze means the canonical rollup moved or someone called freeze() after that. First, read the portal's Frozen event on L1 and confirm the canonical rollup in the Aztec Registry."

  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = 1
  evaluation_periods  = 1
  datapoints_to_alarm = 1
  treat_missing_data  = "notBreaching"

  metric_query {
    id          = "frozen"
    expression  = local.observer_alarm_mi.portal_frozen
    period      = 300
    return_data = true
  }

  alarm_actions = local.observer_alarm_actions
  ok_actions    = local.observer_alarm_actions
  tags          = var.tags
}

resource "aws_cloudwatch_metric_alarm" "net_outflow" {
  alarm_name        = "oxide-l1-observer-portal-outflow-${var.deployment_env_name}"
  alarm_description = "More than ${var.net_outflow_alarm_tokens} tokens left one portal, net of deposits, within about one hour of L1 blocks. Withdrawals have no L1 rate limit, so a drain shows here first. First, list the portal's recent WithdrawalOrRefund and Transfer events on L1 and compare them with the TEE router logs."

  comparison_operator = "GreaterThanThreshold"
  threshold           = var.net_outflow_alarm_tokens
  evaluation_periods  = 1
  datapoints_to_alarm = 1
  treat_missing_data  = "notBreaching"

  metric_query {
    id          = "outflow"
    expression  = local.observer_alarm_mi.net_outflow
    period      = 300
    return_data = true
  }

  alarm_actions = local.observer_alarm_actions
  ok_actions    = local.observer_alarm_actions
  tags          = var.tags
}

resource "aws_cloudwatch_metric_alarm" "deposit_subsidy_low" {
  alarm_name        = "oxide-l1-observer-deposit-subsidy-low-${var.deployment_env_name}"
  alarm_description = "A current deposit subsidy contract holds less than ${var.subsidy_low_alarm_tokens} tokens. Relayers lose the subsidy for sweeping deposits when it runs out. First, fund the deposit subsidy contract of the portal on the observer dashboard."

  comparison_operator = "LessThanThreshold"
  threshold           = var.subsidy_low_alarm_tokens
  evaluation_periods  = 1
  datapoints_to_alarm = 1
  treat_missing_data  = "notBreaching"

  metric_query {
    id          = "balance"
    expression  = local.observer_alarm_mi.deposit_subsidy
    period      = 300
    return_data = true
  }

  alarm_actions = local.observer_alarm_actions
  ok_actions    = local.observer_alarm_actions
  tags          = var.tags
}

resource "aws_cloudwatch_metric_alarm" "withdrawal_subsidy_low" {
  alarm_name        = "oxide-l1-observer-withdrawal-subsidy-low-${var.deployment_env_name}"
  alarm_description = "A current withdrawal subsidy contract holds less than ${var.subsidy_low_alarm_tokens} tokens. Relayers lose the subsidy for finalizing withdrawals and refunds when it runs out. First, fund the withdrawal subsidy contract of the portal on the observer dashboard."

  comparison_operator = "LessThanThreshold"
  threshold           = var.subsidy_low_alarm_tokens
  evaluation_periods  = 1
  datapoints_to_alarm = 1
  treat_missing_data  = "notBreaching"

  metric_query {
    id          = "balance"
    expression  = local.observer_alarm_mi.withdrawal_subsidy
    period      = 300
    return_data = true
  }

  alarm_actions = local.observer_alarm_actions
  ok_actions    = local.observer_alarm_actions
  tags          = var.tags
}

# Missing data breaches: a stopped observer, a failed run and a broken metrics path all stop this gauge. A
# responsive RPC that serves old blocks keeps it flowing, so the age threshold covers that case.
resource "aws_cloudwatch_metric_alarm" "stale" {
  alarm_name        = "oxide-l1-observer-stale-${var.deployment_env_name}"
  alarm_description = "The L1 observer has not reported for ${var.missing_alarm_minutes} minutes, or the finalized block it read is older than ${var.finalized_age_alarm_minutes} minutes. The balance, freeze and outflow alarms cannot fire while this is active. First, read the observer log group, then check the L1 RPC."

  comparison_operator = "GreaterThanThreshold"
  threshold           = var.finalized_age_alarm_minutes * 60
  evaluation_periods  = ceil(var.missing_alarm_minutes / 5)
  datapoints_to_alarm = ceil(var.missing_alarm_minutes / 5)
  treat_missing_data  = "breaching"

  metric_query {
    id          = "age"
    expression  = local.observer_alarm_mi.finalized_age
    period      = 300
    return_data = true
  }

  alarm_actions = local.observer_alarm_actions
  ok_actions    = local.observer_alarm_actions
  tags          = var.tags
}

resource "aws_cloudwatch_metric_alarm" "lambda_errors" {
  alarm_name        = "oxide-l1-observer-errors-${var.deployment_env_name}"
  alarm_description = "The L1 observer Lambda failed at least ${var.lambda_error_alarm_count} times within 15 minutes. The Lambda runtime writes each error and its stack trace to the observer log group."
  namespace         = "AWS/Lambda"
  metric_name       = "Errors"
  dimensions        = { FunctionName = local.name }

  statistic           = "Sum"
  period              = 900
  evaluation_periods  = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = var.lambda_error_alarm_count
  treat_missing_data  = "notBreaching"

  alarm_actions = local.observer_alarm_actions
  ok_actions    = local.observer_alarm_actions
  tags          = var.tags
}

resource "aws_cloudwatch_metric_alarm" "foreign_tee" {
  alarm_name        = "oxide-l1-observer-foreign-tee-${var.deployment_env_name}"
  alarm_description = "A TEE key was registered on a portal by a sender other than the registrar address in the manifest. The portal accepts a withdrawal signature from any registered key. First, find the TEEAdded event and its transaction on L1, and confirm whether the enclave belongs to our fleet."

  comparison_operator = "GreaterThanThreshold"
  threshold           = 0
  evaluation_periods  = 1
  datapoints_to_alarm = 1
  treat_missing_data  = "notBreaching"

  metric_query {
    id          = "registrations"
    expression  = local.observer_alarm_mi.foreign_tee
    period      = 300
    return_data = true
  }

  alarm_actions = local.observer_alarm_actions
  ok_actions    = local.observer_alarm_actions
  tags          = var.tags
}

resource "aws_cloudwatch_metric_alarm" "pcr0_approved" {
  alarm_name        = "oxide-l1-observer-pcr0-approved-${var.deployment_env_name}"
  alarm_description = "A portal approved a new enclave image (TEEPcr0Approved). After the deploy renounces ownership, nobody should be able to do this. First, find the event and its transaction on L1."

  comparison_operator = "GreaterThanThreshold"
  threshold           = 0
  evaluation_periods  = 1
  datapoints_to_alarm = 1
  treat_missing_data  = "notBreaching"

  metric_query {
    id          = "approvals"
    expression  = local.observer_alarm_mi.pcr0_approved
    period      = 300
    return_data = true
  }

  alarm_actions = local.observer_alarm_actions
  ok_actions    = local.observer_alarm_actions
  tags          = var.tags
}

resource "aws_cloudwatch_metric_alarm" "admin_change" {
  alarm_name        = "oxide-l1-observer-admin-change-${var.deployment_env_name}"
  alarm_description = "An admin event occurred on an Oxide contract: an ownership transfer, a name registry setting, a SIPA implementation blessing, a deposit subsidy configuration, a paymaster bundler change or a subsidy defund. First, confirm that the team made the change."

  comparison_operator = "GreaterThanThreshold"
  threshold           = 0
  evaluation_periods  = 1
  datapoints_to_alarm = 1
  treat_missing_data  = "notBreaching"

  metric_query {
    id          = "changes"
    expression  = local.observer_alarm_mi.admin_change
    period      = 300
    return_data = true
  }

  alarm_actions = local.observer_alarm_actions
  ok_actions    = local.observer_alarm_actions
  tags          = var.tags
}

resource "aws_cloudwatch_metric_alarm" "proven_stall" {
  alarm_name        = "oxide-l1-observer-proving-stalled-${var.deployment_env_name}"
  alarm_description = "The proven checkpoint of a current portal rollup has not advanced for ${var.proven_stall_alarm_minutes} minutes. Withdrawals need a proven checkpoint, so they wait. First, check the Aztec prover and the rollup's proven checkpoint on L1."

  comparison_operator = "GreaterThanThreshold"
  threshold           = var.proven_stall_alarm_minutes * 60
  evaluation_periods  = 1
  datapoints_to_alarm = 1
  treat_missing_data  = "notBreaching"

  metric_query {
    id          = "age"
    expression  = local.observer_alarm_mi.proven_age
    period      = 300
    return_data = true
  }

  alarm_actions = local.observer_alarm_actions
  ok_actions    = local.observer_alarm_actions
  tags          = var.tags
}

resource "aws_cloudwatch_metric_alarm" "fpc_unfunded" {
  alarm_name        = "oxide-l1-observer-fpc-unfunded-${var.deployment_env_name}"
  alarm_description = "An FPC funder has offered a caller bounty for ${var.fpc_unfunded_alarm_hours} hours without a Funded event. No caller is bridging fee juice to the FPC. First, check the funder's bounty and call swapToFeeJuiceAndDeposit if it is profitable."

  comparison_operator = "GreaterThanThreshold"
  threshold           = var.fpc_unfunded_alarm_hours * 3600
  evaluation_periods  = 1
  datapoints_to_alarm = 1
  treat_missing_data  = "notBreaching"

  metric_query {
    id          = "age"
    expression  = local.observer_alarm_mi.fpc_unfunded_age
    period      = 300
    return_data = true
  }

  alarm_actions = local.observer_alarm_actions
  ok_actions    = local.observer_alarm_actions
  tags          = var.tags
}
