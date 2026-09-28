# ---------- L1 observer alarms ----------

# These alarms read only metrics the observer already publishes. The observer runs every 5 minutes and records each
# gauge once per run. The balances are sums over every contract of one kind in the manifest, which is one contract
# per kind while an environment runs one portal.
#
# The balance alarms ignore missing data: a late run leaves a window empty, and that must not clear a state that
# holds until someone acts.
locals {
  observer_where         = "WHERE \"service.name\" = 'oxide-l1-observer' AND \"deployment.environment.name\" = '${var.deployment_env_name}'"
  observer_dims_token    = "\"deployment.environment.name\", \"oxide.l1_observer.token_symbol\", \"service.name\""
  observer_alarm_actions = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]

  observer_alarm_mi = {
    deposit_subsidy    = "SELECT MIN(\"oxide.l1_observer.deposit_subsidy.balance\") FROM SCHEMA(\"Oxide\", ${local.observer_dims_token}) ${local.observer_where}"
    withdrawal_subsidy = "SELECT MIN(\"oxide.l1_observer.withdrawal_subsidy.balance\") FROM SCHEMA(\"Oxide\", ${local.observer_dims_token}) ${local.observer_where}"
    fpc_funder_bounty  = "SELECT MIN(\"oxide.l1_observer.fpc_funder.bounty\") FROM SCHEMA(\"Oxide\", ${local.observer_dims_token}) ${local.observer_where}"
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
# Fee Juice for the L2 ClaimFPC. The caller's bounty grows with the balance and with the time since the last
# conversion, and the relayer converts once the bounty covers its gas. A bounty that stays above a clearly profitable
# level means nobody converts, so the ClaimFPC stops being refilled. The bounty only rises until a conversion resets
# it, so the alarm stays in ALARM for the whole outage and recovers on the next conversion.
resource "aws_cloudwatch_metric_alarm" "fpc_funder_stuck" {
  alarm_name        = "oxide-l1-observer-fpc-funder-stuck-${var.deployment_env_name}"
  alarm_description = "The FPC funder has offered a bounty of at least ${var.fpc_funder_bounty_tokens} tokens for ${var.fpc_funder_bounty_minutes} minutes, and nobody converted it to Fee Juice, so the L2 ClaimFPC is not refilled. First, call swapAndDepositAsFeeJuice() on the funder, then check the relayer that normally calls it and its ETH balance."

  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = var.fpc_funder_bounty_tokens
  evaluation_periods  = var.fpc_funder_bounty_minutes / 5
  datapoints_to_alarm = var.fpc_funder_bounty_minutes / 5
  treat_missing_data  = "ignore"

  metric_query {
    id          = "bounty"
    expression  = local.observer_alarm_mi.fpc_funder_bounty
    period      = 300
    return_data = true
  }

  alarm_actions = local.observer_alarm_actions
  ok_actions    = local.observer_alarm_actions
  tags          = var.tags
}
