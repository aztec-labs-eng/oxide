# ---------- L1 observer alarms ----------

# These alarms read only metrics the observer already publishes. The observer runs every 5 minutes and records each
# gauge once per run. The balances are sums over every contract of one kind in the manifest, which is one contract
# per kind while an environment runs one portal.
#
<<<<<<< HEAD
# The frozen and balance alarms ignore missing data: a late run leaves a window empty, and that must not clear a
# state that holds until someone acts. The stopped alarm reports a lasting gap.
=======
# The frozen and subsidy gauges ignore missing data: a late run leaves a window empty, and that must not clear
# a state that holds until someone acts. The stopped alarm reports a lasting gap.
>>>>>>> 4aeb31dc (fix(l1-observer): hold the frozen and subsidy alarms across data gaps)
locals {
  observer_where         = "WHERE \"service.name\" = 'oxide-l1-observer' AND \"deployment.environment.name\" = '${var.deployment_env_name}'"
  observer_dims_base     = "\"deployment.environment.name\", \"service.name\", \"service.version\""
  observer_dims_token    = "\"deployment.environment.name\", \"oxide.l1_observer.token_symbol\", \"service.name\""
  observer_alarm_actions = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]

  observer_alarm_mi = {
    portal_frozen      = "SELECT MAX(\"oxide.l1_observer.portal.frozen\") FROM SCHEMA(\"Oxide\", ${local.observer_dims_base}) ${local.observer_where}"
    deposit_subsidy    = "SELECT MIN(\"oxide.l1_observer.deposit_subsidy.balance\") FROM SCHEMA(\"Oxide\", ${local.observer_dims_token}) ${local.observer_where}"
    withdrawal_subsidy = "SELECT MIN(\"oxide.l1_observer.withdrawal_subsidy.balance\") FROM SCHEMA(\"Oxide\", ${local.observer_dims_token}) ${local.observer_where}"
    escrow_balance     = "SELECT MAX(\"oxide.l1_observer.portal_escrow_balance\") FROM SCHEMA(\"Oxide\", ${local.observer_dims_token}) ${local.observer_where}"
    fpc_funder         = "SELECT MIN(\"oxide.l1_observer.fpc_funder.balance\") FROM SCHEMA(\"Oxide\", ${local.observer_dims_token}) ${local.observer_where}"
  }
}

resource "aws_cloudwatch_metric_alarm" "deposit_subsidy_low" {
  alarm_name        = "oxide-l1-observer-deposit-subsidy-low-${var.deployment_env_name}"
  alarm_description = "The deposit subsidy holds less than ${var.deposit_subsidy_low_tokens} tokens. Relayers lose the deposit sweep subsidy when it runs out. First, fund the deposit subsidy contract."

  comparison_operator = "LessThanThreshold"
  threshold           = var.deposit_subsidy_low_tokens
  evaluation_periods  = 1
  treat_missing_data  = "ignore"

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
  alarm_description = "The withdrawal subsidy holds less than ${var.withdrawal_subsidy_low_tokens} tokens. Relayers lose the withdrawal and refund subsidy when it runs out. First, fund the withdrawal subsidy contract."

  comparison_operator = "LessThanThreshold"
  threshold           = var.withdrawal_subsidy_low_tokens
  evaluation_periods  = 1
  treat_missing_data  = "ignore"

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

# The funder is a pass-through: it collects portal cuts and registration fees, and anyone converts the balance to
# Fee Juice for the L2 ClaimFPC once it reaches the contract minimum. A low balance is its normal state. A balance
# that stays at or above the minimum means nobody converts it, so the ClaimFPC stops being refilled.
resource "aws_cloudwatch_metric_alarm" "fpc_funder_stuck" {
  alarm_name        = "oxide-l1-observer-fpc-funder-stuck-${var.deployment_env_name}"
  alarm_description = "The FPC funder has held at least ${var.fpc_funder_stuck_tokens} tokens for ${var.fpc_funder_stuck_hours} hours, so nobody converts it to Fee Juice and the L2 ClaimFPC is not refilled. First, call swapAndDepositAsFeeJuice() on the funder, then check the relayer that normally calls it and its ETH balance."

  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = var.fpc_funder_stuck_tokens
  evaluation_periods  = var.fpc_funder_stuck_hours
  datapoints_to_alarm = var.fpc_funder_stuck_hours
  treat_missing_data  = "ignore"

  metric_query {
    id          = "balance"
    expression  = local.observer_alarm_mi.fpc_funder
    period      = 3600
    return_data = true
  }

  alarm_actions = local.observer_alarm_actions
  ok_actions    = local.observer_alarm_actions
  tags          = var.tags
}

resource "aws_cloudwatch_metric_alarm" "portal_frozen" {
  alarm_name        = "oxide-l1-observer-portal-frozen-${var.deployment_env_name}"
  alarm_description = "A portal in the manifest is frozen. Deposits and withdrawals stop, and users can only take refunds. The deploy renounces portal ownership, so a freeze means the canonical rollup moved. First, read the portal's Frozen event on L1 and check the canonical rollup in the Aztec Registry."

  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = 1
  evaluation_periods  = 1
  treat_missing_data  = "ignore"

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

# Metric math cannot read a Metrics Insights query, so this alarm names the gauge's exact dimensions, including the
# token symbol the observer reads from the ERC-20 contract. Without a symbol, the alarm is not created.
resource "aws_cloudwatch_metric_alarm" "escrow_drop" {
  count = var.token_symbol == "" ? 0 : 1

  alarm_name        = "oxide-l1-observer-escrow-drop-${var.deployment_env_name}"
  alarm_description = "Portal escrow fell by more than ${var.escrow_drop_alarm_tokens} ${var.token_symbol} from one hour to the next, net of deposits. Withdrawals have no L1 rate limit, so a drain shows here first. First, list the portal's recent WithdrawalOrRefund and token Transfer events on L1 and compare them with the TEE router logs."

  comparison_operator = "GreaterThanThreshold"
  threshold           = var.escrow_drop_alarm_tokens
  evaluation_periods  = 1
  treat_missing_data  = "notBreaching"

  metric_query {
    id          = "drop"
    expression  = "-DIFF(escrow)"
    label       = "Escrow drop since the previous hour"
    return_data = true
  }

  metric_query {
    id          = "escrow"
    return_data = false

    metric {
      namespace   = "Oxide"
      metric_name = "oxide.l1_observer.portal_escrow_balance"
      dimensions = {
        "service.name"                   = "oxide-l1-observer"
        "deployment.environment.name"    = var.deployment_env_name
        "oxide.l1_observer.token_symbol" = var.token_symbol
      }
      period = 3600
      stat   = "Minimum"
    }
  }

  alarm_actions = local.observer_alarm_actions
  ok_actions    = local.observer_alarm_actions
  tags          = var.tags
}

<<<<<<< HEAD
=======
resource "aws_cloudwatch_metric_alarm" "deposit_subsidy_low" {
  alarm_name        = "oxide-l1-observer-deposit-subsidy-low-${var.deployment_env_name}"
  alarm_description = "The deposit subsidy holds less than ${var.subsidy_low_alarm_tokens} tokens. Relayers lose the deposit sweep subsidy when it runs out. First, fund the deposit subsidy contract."

  comparison_operator = "LessThanThreshold"
  threshold           = var.subsidy_low_alarm_tokens
  evaluation_periods  = 1
  treat_missing_data  = "ignore"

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
  alarm_description = "The withdrawal subsidy holds less than ${var.subsidy_low_alarm_tokens} tokens. Relayers lose the withdrawal and refund subsidy when it runs out. First, fund the withdrawal subsidy contract."

  comparison_operator = "LessThanThreshold"
  threshold           = var.subsidy_low_alarm_tokens
  evaluation_periods  = 1
  treat_missing_data  = "ignore"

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

>>>>>>> 4aeb31dc (fix(l1-observer): hold the frozen and subsidy alarms across data gaps)
# Only missing data breaches: a stopped observer, a failed run and a broken metrics path all stop the escrow gauge.
resource "aws_cloudwatch_metric_alarm" "stopped" {
  alarm_name        = "oxide-l1-observer-stopped-${var.deployment_env_name}"
  alarm_description = "The L1 observer has not published the escrow balance for ${var.missing_alarm_minutes} minutes. The freeze, escrow and subsidy alarms cannot fire while this is active. First, read the observer Lambda log group, then check the L1 RPC."

  comparison_operator = "LessThanThreshold"
  threshold           = 0
  evaluation_periods  = ceil(var.missing_alarm_minutes / 5)
  datapoints_to_alarm = ceil(var.missing_alarm_minutes / 5)
  treat_missing_data  = "breaching"

  metric_query {
    id          = "escrow"
    expression  = local.observer_alarm_mi.escrow_balance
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
