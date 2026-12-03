# ---------- L1 observer alarms ----------

# These alarms read only metrics the observer already publishes. The observer runs every 5 minutes and records each
# gauge once per run. Balance gauges are grouped by the token that each contract uses. The token alarms are created
# once for each configured token symbol, so each one keeps its threshold on one token. The subsidy alarms take the MIN
# over the per-label gauges, so an empty subsidy of one label fires.
#
# The frozen and balance alarms ignore missing data: a late run leaves a window empty, and that must not clear a
# state that holds until someone acts. The stopped alarm reports a lasting gap.
locals {
  observer_where         = "WHERE \"service.name\" = 'oxide-l1-observer' AND \"deployment.environment.name\" = '${var.deployment_env_name}'"
  observer_token_symbols = length(var.token_symbols) == 0 ? [""] : var.token_symbols
  observer_token_where = {
    for symbol in local.observer_token_symbols :
    symbol => symbol == "" ? local.observer_where : "${local.observer_where} AND \"oxide.l1_observer.token_symbol\" = '${symbol}'"
  }
  observer_token_suffix  = { for symbol in local.observer_token_symbols : symbol => symbol == "" ? "" : "-${symbol}" }
  observer_dims_base     = "\"deployment.environment.name\", \"service.name\", \"service.version\""
  observer_dims_token    = "\"deployment.environment.name\", \"oxide.l1_observer.token_symbol\", \"service.name\""
  observer_dims_label    = "\"deployment.environment.name\", \"oxide.l1_observer.deployment_label\", \"service.name\""
  observer_dims_balance  = "\"deployment.environment.name\", \"oxide.l1_observer.deployment_label\", \"oxide.l1_observer.token_symbol\", \"service.name\""
  observer_dims_portal   = "\"deployment.environment.name\", \"oxide.l1_observer.deployment_label\", \"oxide.l1_observer.portal_address\", \"oxide.l1_observer.token_symbol\", \"service.name\""
  observer_dims_check    = "\"deployment.environment.name\", \"oxide.l1_observer.check_name\", \"service.name\""
  observer_alarm_actions = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]

  observer_alarm_mi = {
    portal_frozen      = "SELECT MAX(\"oxide.l1_observer.portal.frozen\") FROM SCHEMA(\"Oxide\", ${local.observer_dims_base}) ${local.observer_where}"
    escrow_balance     = "SELECT MAX(\"oxide.l1_observer.portal_escrow_balance\") FROM SCHEMA(\"Oxide\", ${local.observer_dims_token}) ${local.observer_where}"
    proven_tip_overdue = "SELECT MAX(\"oxide.l1_observer.l2.proven_tip_overdue\") FROM SCHEMA(\"Oxide\", ${local.observer_dims_label}) ${local.observer_where}"
    check_failed       = "SELECT SUM(\"oxide.l1_observer.check.failed\") FROM SCHEMA(\"Oxide\", ${local.observer_dims_check}) ${local.observer_where}"
    claimable          = "SELECT MAX(\"oxide.l1_observer.withdrawal.claimable_unclaimed\") FROM SCHEMA(\"Oxide\", ${local.observer_dims_label}) ${local.observer_where}"
    unswept            = "SELECT MAX(\"oxide.l1_observer.sipa_sweep.unswept\") FROM SCHEMA(\"Oxide\", ${local.observer_dims_label}) ${local.observer_where}"
    unexecuted_escrows = "SELECT MAX(\"oxide.l1_observer.swap_escrow.unexecuted\") FROM SCHEMA(\"Oxide\", ${local.observer_dims_label}) ${local.observer_where}"
    refund_pending_age = "SELECT MAX(\"oxide.l1_observer.migration.refund_pending_oldest_age\") FROM SCHEMA(\"Oxide\", ${local.observer_dims_label}) ${local.observer_where}"
    fee_headroom       = "SELECT MIN(\"oxide.l1_observer.claim_fpc.fee_headroom\") FROM SCHEMA(\"Oxide\", ${local.observer_dims_label}) ${local.observer_where}"
    unmatched          = "SELECT MAX(\"oxide.l1_observer.withdrawal.unmatched\") FROM SCHEMA(\"Oxide\", ${local.observer_dims_label}) ${local.observer_where}"
  }

  observer_token_alarm_mi = {
    for symbol, where in local.observer_token_where : symbol => {
      deposit_subsidy    = "SELECT MIN(\"oxide.l1_observer.label.deposit_subsidy.balance\") FROM SCHEMA(\"Oxide\", ${local.observer_dims_balance}) ${where}"
      withdrawal_subsidy = "SELECT MIN(\"oxide.l1_observer.label.withdrawal_subsidy.balance\") FROM SCHEMA(\"Oxide\", ${local.observer_dims_balance}) ${where}"
      stablecoin_subsidy = "SELECT MIN(\"oxide.l1_observer.label.stablecoin_withdrawal_subsidy.balance\") FROM SCHEMA(\"Oxide\", ${local.observer_dims_balance}) ${where}"
      fpc_funder_bounty  = "SELECT MIN(\"oxide.l1_observer.fpc_funder.bounty\") FROM SCHEMA(\"Oxide\", ${local.observer_dims_token}) ${where}"
      migration_subsidy  = "SELECT MIN(\"oxide.l1_observer.migration.subsidy_balance\") FROM SCHEMA(\"Oxide\", ${local.observer_dims_balance}) ${where}"
    }
  }
}

resource "aws_cloudwatch_metric_alarm" "deposit_subsidy_low" {
  for_each = local.observer_token_alarm_mi

  alarm_name        = "oxide-l1-observer-deposit-subsidy-low-${var.deployment_env_name}${local.observer_token_suffix[each.key]}"
  alarm_description = "The deposit subsidy of a label holds less than ${var.subsidy_low_tokens} tokens. Relayers lose the deposit sweep subsidy when it runs out. Labels with all portals frozen are left out. Find the label in oxide.l1_observer.label.deposit_subsidy.balance and fund its deposit subsidy contract."

  comparison_operator = "LessThanThreshold"
  threshold           = var.subsidy_low_tokens
  evaluation_periods  = 1
  treat_missing_data  = "ignore"

  metric_query {
    id          = "balance"
    expression  = each.value.deposit_subsidy
    period      = 300
    return_data = true
  }

  alarm_actions = local.observer_alarm_actions
  ok_actions    = local.observer_alarm_actions
  tags          = var.tags
}

resource "aws_cloudwatch_metric_alarm" "withdrawal_subsidy_low" {
  for_each = local.observer_token_alarm_mi

  alarm_name        = "oxide-l1-observer-withdrawal-subsidy-low-${var.deployment_env_name}${local.observer_token_suffix[each.key]}"
  alarm_description = "The withdrawal subsidy of a label holds less than ${var.subsidy_low_tokens} tokens. Relayers lose the withdrawal and refund subsidy of the plain withdrawal executor when it runs out. A subsidy whose caps are all zero is left out. Find the label in oxide.l1_observer.label.withdrawal_subsidy.balance and fund its withdrawal subsidy contract."

  comparison_operator = "LessThanThreshold"
  threshold           = var.subsidy_low_tokens
  evaluation_periods  = 1
  treat_missing_data  = "ignore"

  metric_query {
    id          = "balance"
    expression  = each.value.withdrawal_subsidy
    period      = 300
    return_data = true
  }

  alarm_actions = local.observer_alarm_actions
  ok_actions    = local.observer_alarm_actions
  tags          = var.tags
}

resource "aws_cloudwatch_metric_alarm" "stablecoin_withdrawal_subsidy_low" {
  for_each = local.observer_token_alarm_mi

  alarm_name        = "oxide-l1-observer-stablecoin-withdrawal-subsidy-low-${var.deployment_env_name}${local.observer_token_suffix[each.key]}"
  alarm_description = "The stablecoin withdrawal subsidy of a label holds less than ${var.subsidy_low_tokens} tokens. Relayers lose the subsidy of the withdrawals that pay out in DAI, USDC or USDT when it runs out, and with the floor on these withdrawals then wait for a lower gas price. A subsidy whose cap is zero is left out. Find the label in oxide.l1_observer.label.stablecoin_withdrawal_subsidy.balance and fund the StablecoinWithdrawalSubsidy of its bridge."

  comparison_operator = "LessThanThreshold"
  threshold           = var.subsidy_low_tokens
  evaluation_periods  = 1
  treat_missing_data  = "ignore"

  metric_query {
    id          = "balance"
    expression  = each.value.stablecoin_subsidy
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
  for_each = local.observer_token_alarm_mi

  alarm_name        = "oxide-l1-observer-fpc-funder-stuck-${var.deployment_env_name}${local.observer_token_suffix[each.key]}"
  alarm_description = "The FPC funder has offered a bounty of at least ${var.fpc_funder_bounty_tokens} tokens for ${var.fpc_funder_bounty_minutes} minutes, and nobody converted it to Fee Juice, so the L2 ClaimFPC is not refilled. First, call swapAndDepositAsFeeJuice() on the funder, then check the relayer that normally calls it and its ETH balance."

  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = var.fpc_funder_bounty_tokens
  evaluation_periods  = var.fpc_funder_bounty_minutes / 5
  datapoints_to_alarm = var.fpc_funder_bounty_minutes / 5
  treat_missing_data  = "ignore"

  metric_query {
    id          = "bounty"
    expression  = each.value.fpc_funder_bounty
    period      = 300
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
# token symbol the observer reads from the ERC-20 contract. It is created once for each configured symbol, and not at
# all without one.
resource "aws_cloudwatch_metric_alarm" "escrow_drop" {
  for_each = toset(var.token_symbols)

  alarm_name        = "oxide-l1-observer-escrow-drop-${var.deployment_env_name}-${each.key}"
  alarm_description = "Portal escrow fell by more than ${var.escrow_drop_alarm_tokens} ${each.key} from one hour to the next, net of deposits. Withdrawals have no L1 rate limit, so a drain shows here first. First, list the portal's recent WithdrawalOrRefund and token Transfer events on L1 and compare them with the TEE router logs."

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
        "oxide.l1_observer.token_symbol" = each.key
      }
      period = 3600
      stat   = "Minimum"
    }
  }

  alarm_actions = local.observer_alarm_actions
  ok_actions    = local.observer_alarm_actions
  tags          = var.tags
}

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

# The L2 checks publish per manifest label, and each query takes the MAX or SUM over the labels, so one alarm covers
# every deployment of the env. A label that stays stale keeps an alarm active, so a retired label must leave the
# manifest. Missing data is ignored: the stopped alarm reports a dead observer, and the check alarm reports a check
# that ran and failed.
resource "aws_cloudwatch_metric_alarm" "l2_proven_tip_stale" {
  alarm_name        = "oxide-l1-observer-l2-proven-tip-stale-${var.deployment_env_name}"
  alarm_description = "The rollup of a deployment in this environment has not proven an epoch within its proof submission window, about 77 minutes on testnet, for 15 minutes. Users cannot claim withdrawals on L1 until the rollup proves new epochs. The alarm takes the MAX over the labels, so remove a retired label from the manifest when its rollup stops. First check the observer dashboard, then the Aztec node of the label and the rollup's proving status."

  comparison_operator = "GreaterThanThreshold"
  threshold           = 0
  evaluation_periods  = 3
  datapoints_to_alarm = 3
  treat_missing_data  = "ignore"

  metric_query {
    id          = "overdue"
    expression  = local.observer_alarm_mi.proven_tip_overdue
    period      = 300
    return_data = true
  }

  alarm_actions = local.observer_alarm_actions
  ok_actions    = local.observer_alarm_actions
  tags          = var.tags
}

resource "aws_cloudwatch_metric_alarm" "check_failed" {
  alarm_name        = "oxide-l1-observer-check-failed-${var.deployment_env_name}"
  alarm_description = "At least ${var.check_failure_count} observer checks failed within ${var.check_failure_minutes} minutes. A check fails when it does not finish or fails for a label, and one run counts once per failed check. The labels that worked still published. The check_name dimension names the failed check, and the observer log names the check, the label, and the error. First read the observer log. For nodes, l2_tips, or l2_fees, check the Aztec node of the label. For withdrawals, sipa_sweeps, or tracked_operations, check the Aztec node of the label and the L1 RPC. For relayer_break_even, which reads only L1, check the L1 RPC and the ETH/USD price feed of the subsidies of the label, because an answer older than 1 hour fails the label. For migrations, which reads only L1, check the L1 RPC and the migration executors and subsidies of the label in the manifest."

  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = var.check_failure_count
  evaluation_periods  = 1
  treat_missing_data  = "notBreaching"

  metric_query {
    id          = "failed"
    expression  = local.observer_alarm_mi.check_failed
    period      = var.check_failure_minutes * 60
    return_data = true
  }

  alarm_actions = local.observer_alarm_actions
  ok_actions    = local.observer_alarm_actions
  tags          = var.tags
}

resource "aws_cloudwatch_metric_alarm" "withdrawals_unclaimed" {
  alarm_name        = "oxide-l1-observer-withdrawals-unclaimed-${var.deployment_env_name}"
  alarm_description = "For 15 minutes, a proven L2 withdrawal of a deployment is not claimed on L1 for longer than OXIDE_L1_OBSERVER_WITHDRAWAL_STUCK_AFTER_SECONDS (2 hours by default) after the first L1 proof of its checkpoint. The user's funds have left L2 and are not paid on L1. On a frozen portal, only withdrawals up to the freeze checkpoint count. Check the relayers of the label (the dashboard shows the count and oldest age per label), the withdrawal subsidy balance and the L1 gas price. First check oxide.relayer.l1_operation.count with outcome deferred and defer_reason gas_price_above_max: then the fee cap of the relayer stops it. Then compare the tip of the withdrawal with oxide.l1_observer.relayer.min_tip of the label and the withdrawal kind: a lower tip does not pay the L1 gas. If no relayer picks it up, finalize the withdrawal by hand with the ops script."

  comparison_operator = "GreaterThanThreshold"
  threshold           = 0
  evaluation_periods  = 3
  datapoints_to_alarm = 3
  treat_missing_data  = "ignore"

  metric_query {
    id          = "claimable"
    expression  = local.observer_alarm_mi.claimable
    period      = 300
    return_data = true
  }

  alarm_actions = local.observer_alarm_actions
  ok_actions    = local.observer_alarm_actions
  tags          = var.tags
}

# Operators rescue SIPAs one by one while new ones pass the stuck threshold, so the count can touch 0 for one run
# during an incident. The alarm clears only after 4 good periods of 6, so one such run does not split the incident.
resource "aws_cloudwatch_metric_alarm" "sipa_sweeps_unswept" {
  alarm_name        = "oxide-l1-observer-sipa-sweeps-unswept-${var.deployment_env_name}"
  alarm_description = "A deployment in this environment has a SIPA that still holds a deposit after the observer's stuck threshold from its sweep broadcast (OXIDE_L1_OBSERVER_SIPA_STUCK_AFTER_SECONDS, 1 hour by default), in 3 of the last 6 five-minute periods. The alarm clears after 4 periods without one. The relayers that serve the label are not executing the sweep, or every execution reverts. A user's deposit is not credited on L2. A SIPA at or below its deposit fee never counts, because no sweep can execute for it. A SIPA that is swept and not resweepable never counts: it is stranded, and only a recovery by the user can move its balance. First check the relayers of the label and their L1 operation outcomes: defer_reason gas_price_above_max means the relayer fee cap stops the sweep. Then compare the L1 base fee with oxide.l1_observer.relayer.break_even_gwei, and check the deposit subsidy balance. The observer log names the SIPA and the token of every row it drops after the TTL."

  comparison_operator = "GreaterThanThreshold"
  threshold           = 0
  evaluation_periods  = 6
  datapoints_to_alarm = 3
  treat_missing_data  = "ignore"

  metric_query {
    id          = "unswept"
    expression  = local.observer_alarm_mi.unswept
    period      = 300
    return_data = true
  }

  alarm_actions = local.observer_alarm_actions
  ok_actions    = local.observer_alarm_actions
  tags          = var.tags
}

resource "aws_cloudwatch_metric_alarm" "swap_escrows_unexecuted" {
  alarm_name        = "oxide-l1-observer-swap-escrows-unexecuted-${var.deployment_env_name}"
  alarm_description = "A swap or bridge escrow holds more than its relayer tip for longer than OXIDE_L1_OBSERVER_SWAP_ESCROW_STUCK_AFTER_SECONDS (30 minutes by default), its deployAndExecute runs in a simulation, and the tip covers the gas cost at current L1 fees, but no relayer runs it. When the price feed of the label is not available, the observer counts each escrow with a nonzero tip. Check that the relayers of the label are up and see the broadcast, and whether the fisherman defers the operation for L1 gas."

  comparison_operator = "GreaterThanThreshold"
  threshold           = 0
  evaluation_periods  = 6
  datapoints_to_alarm = 3
  treat_missing_data  = "ignore"

  metric_query {
    id          = "unexecuted"
    expression  = local.observer_alarm_mi.unexecuted_escrows
    period      = 300
    return_data = true
  }

  alarm_actions = local.observer_alarm_actions
  ok_actions    = local.observer_alarm_actions
  tags          = var.tags
}

resource "aws_cloudwatch_metric_alarm" "migration_refund_pending" {
  alarm_name        = "oxide-l1-observer-migration-refund-pending-${var.deployment_env_name}"
  alarm_description = "A refund is broadcast for longer than 1 hour, and its simulation runs or reverts on an unregistered TEE or a cap, but no relayer runs it. First check if the fisherman defers refund operations for gas_price_above_max, because then the fee cap of the relayer stops them. Then compare the refund tip with oxide.l1_observer.relayer.min_tip of the label and the refund kind. A lower tip is unprofitable, because the refund tip and the withdrawal subsidy do not cover the refund gas: fix it with setFlowPricing or a higher refund tip in the wallet. Rebroadcasting the same call does not help."

  comparison_operator = "GreaterThanThreshold"
  threshold           = 3600
  evaluation_periods  = 1
  treat_missing_data  = "ignore"

  metric_query {
    id          = "oldest_age"
    expression  = local.observer_alarm_mi.refund_pending_age
    period      = 300
    return_data = true
  }

  alarm_actions = local.observer_alarm_actions
  ok_actions    = local.observer_alarm_actions
  tags          = var.tags
}

resource "aws_cloudwatch_metric_alarm" "migration_subsidy_low" {
  for_each = local.observer_token_alarm_mi

  alarm_name        = "oxide-l1-observer-migration-subsidy-low-${var.deployment_env_name}${local.observer_token_suffix[each.key]}"
  alarm_description = "The migration subsidies of a label hold less than ${var.subsidy_low_tokens} tokens. Relayers lose the migration subsidy when it runs out, and a migration then needs a tip that pays the relayer. Find the label in oxide.l1_observer.migration.subsidy_balance and fund the MigrationSubsidy of its migration feature. Ignore this alarm after the migration ends and the owner defunds the subsidy."

  comparison_operator = "LessThanThreshold"
  threshold           = var.subsidy_low_tokens
  evaluation_periods  = 1
  treat_missing_data  = "ignore"

  metric_query {
    id          = "balance"
    expression  = each.value.migration_subsidy
    period      = 300
    return_data = true
  }

  alarm_actions = local.observer_alarm_actions
  ok_actions    = local.observer_alarm_actions
  tags          = var.tags
}

# The observer divides the cap by 1.5 times the fee, but the wallet declares the cap itself as the max fee of a
# sponsored transaction. Sponsorship fails only when the fee is above the cap, which is a headroom below 1 / 1.5.
resource "aws_cloudwatch_metric_alarm" "claim_fpc_fee_headroom" {
  alarm_name        = "oxide-l1-observer-claim-fpc-fee-headroom-${var.deployment_env_name}"
  alarm_description = "Sponsored zk.money transactions fail now: the L2 or DA min fee is above the ClaimFPC cap. zk.money shows the app as unavailable until the fee falls. If it lasts, tell zk.money by hand to change the cap."

  comparison_operator = "LessThanThreshold"
  threshold           = 1 / 1.5
  evaluation_periods  = 3
  datapoints_to_alarm = 2
  treat_missing_data  = "ignore"

  metric_query {
    id          = "headroom"
    expression  = local.observer_alarm_mi.fee_headroom
    period      = 300
    return_data = true
  }

  alarm_actions = local.observer_alarm_actions
  ok_actions    = local.observer_alarm_actions
  tags          = var.tags
}

resource "aws_cloudwatch_metric_alarm" "escrow_unexplained" {
  alarm_name        = "oxide-l1-observer-escrow-unexplained-${var.deployment_env_name}"
  alarm_description = "Funds left the portal outside a known operation. Treat this as a possible exploit: check the portal's L1 transactions in the window. A real drain also fires the escrow-drop alarm."

  comparison_operator = "LessThanThreshold"
  threshold           = 0
  evaluation_periods  = 1
  treat_missing_data  = "ignore"

  metric_query {
    id          = "unexplained"
    expression  = "SELECT MIN(\"oxide.l1_observer.portal.escrow_unexplained\") FROM SCHEMA(\"Oxide\", ${local.observer_dims_portal}) ${local.observer_where}"
    period      = 300
    return_data = true
  }

  alarm_actions = local.observer_alarm_actions
  ok_actions    = local.observer_alarm_actions
  tags          = var.tags
}

resource "aws_cloudwatch_metric_alarm" "withdrawal_unmatched" {
  alarm_name        = "oxide-l1-observer-withdrawal-unmatched-${var.deployment_env_name}"
  alarm_description = "An L1 withdrawal matches no L2 burn in the lookback, usually a late claim. Look for its burn on L2. If none exists, treat it as a possible exploit."

  comparison_operator = "GreaterThanThreshold"
  threshold           = 0
  evaluation_periods  = 1
  treat_missing_data  = "ignore"

  metric_query {
    id          = "unmatched"
    expression  = local.observer_alarm_mi.unmatched
    period      = 300
    return_data = true
  }

  tags = var.tags
}
