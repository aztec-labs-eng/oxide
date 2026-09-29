# ---------- Observer dashboard ----------

locals {
  observer_dimensions         = "\"deployment.environment.name\", \"service.name\", \"service.version\""
  observer_balance_dimensions = "\"deployment.environment.name\", \"oxide.l1_observer.token_symbol\", \"service.name\""
  observer_label_dimensions   = "\"deployment.environment.name\", \"oxide.l1_observer.deployment_label\", \"service.name\""
  observer_label_token_dims   = "\"deployment.environment.name\", \"oxide.l1_observer.deployment_label\", \"oxide.l1_observer.token_symbol\", \"service.name\""
  observer_filter             = "\"service.name\"=\"oxide-l1-observer\" \"deployment.environment.name\"=\"${var.deployment_env_name}\""

  observer_search = {
    portal_total       = "SEARCH('{Oxide,${local.observer_balance_dimensions}} MetricName=\"oxide.l1_observer.portal_escrow_balance\" ${local.observer_filter}', 'Maximum', 300)"
    sipa_deployed      = "SEARCH('{Oxide,${local.observer_dimensions}} MetricName=\"oxide.l1_observer.sipa.deployed\" ${local.observer_filter}', 'Maximum', 300)"
    accounts           = "SEARCH('{Oxide,${local.observer_dimensions}} MetricName=\"oxide.l1_observer.account.deployed\" ${local.observer_filter}', 'Maximum', 300)"
    frozen_portals     = "SEARCH('{Oxide,${local.observer_dimensions}} MetricName=\"oxide.l1_observer.portal.frozen\" ${local.observer_filter}', 'Maximum', 300)"
    deposit_subsidy    = "SEARCH('{Oxide,${local.observer_balance_dimensions}} MetricName=\"oxide.l1_observer.deposit_subsidy.balance\" ${local.observer_filter}', 'Maximum', 300)"
    withdrawal_subsidy = "SEARCH('{Oxide,${local.observer_balance_dimensions}} MetricName=\"oxide.l1_observer.withdrawal_subsidy.balance\" ${local.observer_filter}', 'Maximum', 300)"
    prover_subsidy     = "SEARCH('{Oxide,${local.observer_balance_dimensions}} MetricName=\"oxide.l1_observer.prover_subsidy.balance\" ${local.observer_filter}', 'Maximum', 300)"
    fpc_balance        = "SEARCH('{Oxide,${local.observer_balance_dimensions}} MetricName=\"oxide.l1_observer.fpc_funder.balance\" ${local.observer_filter}', 'Maximum', 300)"
    fpc_bounty         = "SEARCH('{Oxide,${local.observer_balance_dimensions}} MetricName=\"oxide.l1_observer.fpc_funder.bounty\" ${local.observer_filter}', 'Maximum', 300)"
    deposit_count      = "SEARCH('{Oxide,${local.observer_dimensions}} MetricName=\"oxide.l1_observer.portal.deposit.count\" ${local.observer_filter}', 'Maximum', 300)"
    deposit_volume     = "SEARCH('{Oxide,${local.observer_balance_dimensions}} MetricName=\"oxide.l1_observer.portal.deposit.volume\" ${local.observer_filter}', 'Maximum', 300)"
    withdrawal_count   = "SEARCH('{Oxide,${local.observer_dimensions}} MetricName=\"oxide.l1_observer.portal.withdrawal.count\" ${local.observer_filter}', 'Maximum', 300)"
    withdrawal_volume  = "SEARCH('{Oxide,${local.observer_balance_dimensions}} MetricName=\"oxide.l1_observer.portal.withdrawal.volume\" ${local.observer_filter}', 'Maximum', 300)"
    refund_count       = "SEARCH('{Oxide,${local.observer_dimensions}} MetricName=\"oxide.l1_observer.portal.refund.count\" ${local.observer_filter}', 'Maximum', 300)"
    refund_volume      = "SEARCH('{Oxide,${local.observer_balance_dimensions}} MetricName=\"oxide.l1_observer.portal.refund.volume\" ${local.observer_filter}', 'Maximum', 300)"
    tip_count          = "SEARCH('{Oxide,${local.observer_dimensions}} MetricName=\"oxide.l1_observer.portal.tip_released.count\" ${local.observer_filter}', 'Maximum', 300)"
    tip_volume         = "SEARCH('{Oxide,${local.observer_balance_dimensions}} MetricName=\"oxide.l1_observer.portal.tip_released.volume\" ${local.observer_filter}', 'Maximum', 300)"
    registration_count = "SEARCH('{Oxide,${local.observer_dimensions}} MetricName=\"oxide.l1_observer.registration.count\" ${local.observer_filter}', 'Maximum', 300)"
    registration_fees  = "SEARCH('{Oxide,${local.observer_balance_dimensions}} MetricName=\"oxide.l1_observer.registration.fees\" ${local.observer_filter}', 'Maximum', 300)"
    proven_tip_age     = "SEARCH('{Oxide,${local.observer_label_dimensions}} MetricName=\"oxide.l1_observer.l2.proven_tip_age\" ${local.observer_filter}', 'Maximum', 300)"
    proven_tip_overdue = "SEARCH('{Oxide,${local.observer_label_dimensions}} MetricName=\"oxide.l1_observer.l2.proven_tip_overdue\" ${local.observer_filter}', 'Maximum', 300)"
    finalized_tip_age  = "SEARCH('{Oxide,${local.observer_label_dimensions}} MetricName=\"oxide.l1_observer.l2.finalized_tip_age\" ${local.observer_filter}', 'Maximum', 300)"
    proven_tip_block   = "SEARCH('{Oxide,${local.observer_label_dimensions}} MetricName=\"oxide.l1_observer.l2.proven_tip_block\" ${local.observer_filter}', 'Maximum', 300)"
    unclaimed          = "SEARCH('{Oxide,${local.observer_label_dimensions}} MetricName=\"oxide.l1_observer.withdrawal.unclaimed\" ${local.observer_filter}', 'Maximum', 300)"
    unclaimed_volume   = "SEARCH('{Oxide,${local.observer_label_token_dims}} MetricName=\"oxide.l1_observer.withdrawal.unclaimed_volume\" ${local.observer_filter}', 'Maximum', 300)"
    unclaimed_oldest   = "SEARCH('{Oxide,${local.observer_label_dimensions}} MetricName=\"oxide.l1_observer.withdrawal.unclaimed_oldest_age\" ${local.observer_filter}', 'Maximum', 300)"
    sweeps_open        = "SEARCH('{Oxide,${local.observer_label_dimensions}} MetricName=\"oxide.l1_observer.sipa_sweep.open\" ${local.observer_filter}', 'Maximum', 300)"
    sweeps_unswept     = "SEARCH('{Oxide,${local.observer_label_dimensions}} MetricName=\"oxide.l1_observer.sipa_sweep.unswept\" ${local.observer_filter}', 'Maximum', 300)"
    sweeps_oldest      = "SEARCH('{Oxide,${local.observer_label_dimensions}} MetricName=\"oxide.l1_observer.sipa_sweep.unswept_oldest_age\" ${local.observer_filter}', 'Maximum', 300)"
  }
}

moved {
  from = aws_cloudwatch_dashboard.l1_observer
  to   = aws_cloudwatch_dashboard.observer
}

resource "aws_cloudwatch_dashboard" "observer" {
  dashboard_name = "oxide-l1-observer-${var.deployment_env_name}"

  dashboard_body = jsonencode({
    widgets = [
      {
        type   = "text"
        x      = 0
        y      = 0
        width  = 24
        height = 7
        properties = {
          markdown = join("\n\n", [
            "## Oxide L1 protocol (${var.deployment_env_name})",
            "**Portal balances** use the ERC-20 symbol read from the token contract. If the contract does not provide a valid symbol, the legend shows its address. **All portals** is the sum over every portal listed in the deployment-env manifest. Balances below 0.000001 token report as zero.",
            "**Deployed SIPAs** are Segregated Incoming Payment Address contracts used for private deposits and registration. The value excludes resolved or funded SIPA addresses that do not have contract code. **Deployed accounts** are Oxide ERC-4337 smart-account contracts.",
            "**Protocol funding** shows current deposit-subsidy, withdrawal-subsidy, prover-subsidy, and FPC-funder token balances. Each subsidy contract pays from its own balance. The FPC bounty is the amount currently offered to a caller that funds fee juice.",
            "**Observed activity** contains cumulative finalized L1 events since this observer initialized its cursor. It excludes events from before that point.",
            "**L2 tips** show, per manifest label, the age of the proven and finalized L2 tips of its rollup, from their block timestamps. **Overdue** is the part of the proven tip age beyond the proof submission window of the rollup, and it is zero while the rollup proves on time. A user can claim a withdrawal on L1 only after the rollup proves its burn block.",
            "**Unclaimed withdrawals** are proven L2 burns of a label whose withdrawal id is not spent on its portal after the observer's stuck threshold (2 hours by default). The observer scans the last 20,000 L2 blocks below the proven tip and excludes frozen portals.",
            "**Unswept SIPAs** are SIPAs of a label with a sweep broadcast on L2 that still hold a balance. **Open** counts every such SIPA; **unswept** counts those older than the observer's stuck threshold (1 hour by default) from the broadcast. The observer learns a sweep only while the node still holds the broadcast tx, so a broadcast that finalizes during an observer outage is not counted.",
          ])
        }
      },
      {
        type   = "metric"
        x      = 0
        y      = 7
        width  = 16
        height = 6
        properties = {
          title     = "Current portal balances"
          region    = var.region
          period    = 300
          view      = "singleValue"
          sparkline = true
          metrics = [
            [{ expression = local.observer_search.portal_total, id = "total", label = "All portals ($${PROP('Dim.oxide.l1_observer.token_symbol')})" }],
          ]
          yAxis = { left = { min = 0, showUnits = false } }
        }
      },
      {
        type   = "metric"
        x      = 16
        y      = 7
        width  = 8
        height = 6
        properties = {
          title     = "Current deployed contracts"
          region    = var.region
          period    = 300
          view      = "singleValue"
          sparkline = true
          metrics = [
            [{ expression = local.observer_search.sipa_deployed, id = "sipas_raw", visible = false }],
            [{ expression = "MAX(sipas_raw)", id = "sipas", label = "SIPA contracts" }],
            [{ expression = local.observer_search.accounts, id = "accounts_raw", visible = false }],
            [{ expression = "MAX(accounts_raw)", id = "accounts", label = "ERC-4337 accounts" }],
            [{ expression = local.observer_search.frozen_portals, id = "frozen_raw", visible = false }],
            [{ expression = "MAX(frozen_raw)", id = "frozen", label = "Frozen portals" }],
          ]
          yAxis = { left = { min = 0, showUnits = false } }
        }
      },
      {
        type   = "metric"
        x      = 0
        y      = 13
        width  = 12
        height = 6
        properties = {
          title     = "Current protocol funding"
          region    = var.region
          period    = 300
          view      = "singleValue"
          sparkline = true
          metrics = [
            [{ expression = local.observer_search.deposit_subsidy, id = "deposit_subsidy", label = "Deposit subsidy ($${PROP('Dim.oxide.l1_observer.token_symbol')})" }],
            [{ expression = local.observer_search.withdrawal_subsidy, id = "withdrawal_subsidy", label = "Withdrawal subsidy ($${PROP('Dim.oxide.l1_observer.token_symbol')})" }],
            [{ expression = local.observer_search.prover_subsidy, id = "prover_subsidy", label = "Prover subsidy ($${PROP('Dim.oxide.l1_observer.token_symbol')})" }],
            [{ expression = local.observer_search.fpc_balance, id = "fpc_balance", label = "FPC funder balance ($${PROP('Dim.oxide.l1_observer.token_symbol')})" }],
            [{ expression = local.observer_search.fpc_bounty, id = "fpc_bounty", label = "FPC caller bounty ($${PROP('Dim.oxide.l1_observer.token_symbol')})" }],
          ]
          yAxis = { left = { min = 0, showUnits = false } }
        }
      },
      {
        type   = "metric"
        x      = 12
        y      = 13
        width  = 12
        height = 6
        properties = {
          title     = "Observed finalized events"
          region    = var.region
          period    = 300
          view      = "singleValue"
          sparkline = true
          metrics = [
            [{ expression = local.observer_search.deposit_count, id = "deposit_count_raw", visible = false }],
            [{ expression = "MAX(deposit_count_raw)", id = "deposit_count", label = "Deposits" }],
            [{ expression = local.observer_search.withdrawal_count, id = "withdrawal_count_raw", visible = false }],
            [{ expression = "MAX(withdrawal_count_raw)", id = "withdrawal_count", label = "Withdrawals" }],
            [{ expression = local.observer_search.refund_count, id = "refund_count_raw", visible = false }],
            [{ expression = "MAX(refund_count_raw)", id = "refund_count", label = "Refunds" }],
            [{ expression = local.observer_search.tip_count, id = "tip_count_raw", visible = false }],
            [{ expression = "MAX(tip_count_raw)", id = "tip_count", label = "Tip releases" }],
            [{ expression = local.observer_search.registration_count, id = "registration_count_raw", visible = false }],
            [{ expression = "MAX(registration_count_raw)", id = "registration_count", label = "Registrations" }],
          ]
          yAxis = { left = { min = 0, showUnits = false } }
        }
      },
      {
        type   = "metric"
        x      = 0
        y      = 19
        width  = 12
        height = 6
        properties = {
          title     = "Observed finalized token amounts"
          region    = var.region
          period    = 300
          view      = "singleValue"
          sparkline = true
          metrics = [
            [{ expression = local.observer_search.deposit_volume, id = "deposit_volume", label = "Net deposits ($${PROP('Dim.oxide.l1_observer.token_symbol')})" }],
            [{ expression = local.observer_search.withdrawal_volume, id = "withdrawal_volume", label = "Net withdrawals ($${PROP('Dim.oxide.l1_observer.token_symbol')})" }],
            [{ expression = local.observer_search.refund_volume, id = "refund_volume", label = "Net refunds ($${PROP('Dim.oxide.l1_observer.token_symbol')})" }],
            [{ expression = local.observer_search.tip_volume, id = "tip_volume", label = "Tips released ($${PROP('Dim.oxide.l1_observer.token_symbol')})" }],
            [{ expression = local.observer_search.registration_fees, id = "registration_fees", label = "Registration fees ($${PROP('Dim.oxide.l1_observer.token_symbol')})" }],
          ]
          yAxis = { left = { min = 0, showUnits = false } }
        }
      },
      {
        type   = "metric"
        x      = 12
        y      = 19
        width  = 12
        height = 6
        properties = {
          title  = "Portal balance history"
          region = var.region
          period = 300
          view   = "timeSeries"
          metrics = [
            [{ expression = local.observer_search.portal_total, id = "total_history", label = "All portals ($${PROP('Dim.oxide.l1_observer.token_symbol')})" }],
          ]
          yAxis = { left = { min = 0, label = "Token units", showUnits = false } }
        }
      },
      {
        type   = "metric"
        x      = 0
        y      = 25
        width  = 12
        height = 6
        properties = {
          title  = "Protocol funding history"
          region = var.region
          period = 300
          view   = "timeSeries"
          metrics = [
            [{ expression = local.observer_search.deposit_subsidy, id = "deposit_subsidy_history", label = "Deposit subsidy ($${PROP('Dim.oxide.l1_observer.token_symbol')})" }],
            [{ expression = local.observer_search.withdrawal_subsidy, id = "withdrawal_subsidy_history", label = "Withdrawal subsidy ($${PROP('Dim.oxide.l1_observer.token_symbol')})" }],
            [{ expression = local.observer_search.prover_subsidy, id = "prover_subsidy_history", label = "Prover subsidy ($${PROP('Dim.oxide.l1_observer.token_symbol')})" }],
            [{ expression = local.observer_search.fpc_balance, id = "fpc_balance_history", label = "FPC funder ($${PROP('Dim.oxide.l1_observer.token_symbol')})" }],
            [{ expression = local.observer_search.fpc_bounty, id = "fpc_bounty_history", label = "FPC bounty ($${PROP('Dim.oxide.l1_observer.token_symbol')})" }],
          ]
          yAxis = { left = { min = 0, label = "Token units", showUnits = false } }
        }
      },
      {
        type   = "metric"
        x      = 12
        y      = 25
        width  = 12
        height = 6
        properties = {
          title  = "Deployed contract history"
          region = var.region
          period = 300
          view   = "timeSeries"
          metrics = [
            [{ expression = local.observer_search.sipa_deployed, id = "sipas_history_raw", visible = false }],
            [{ expression = "MAX(sipas_history_raw)", id = "sipas_history", label = "SIPA contracts" }],
            [{ expression = local.observer_search.accounts, id = "accounts_history_raw", visible = false }],
            [{ expression = "MAX(accounts_history_raw)", id = "accounts_history", label = "ERC-4337 accounts" }],
            [{ expression = local.observer_search.frozen_portals, id = "frozen_history_raw", visible = false }],
            [{ expression = "MAX(frozen_history_raw)", id = "frozen_history", label = "Frozen portals" }],
          ]
          yAxis = { left = { min = 0, label = "Deployed contracts", showUnits = false } }
        }
      },
      {
        type   = "metric"
        x      = 0
        y      = 31
        width  = 12
        height = 6
        properties = {
          title     = "L2 tips"
          region    = var.region
          period    = 300
          view      = "singleValue"
          sparkline = true
          metrics = [
            [{ expression = local.observer_search.proven_tip_age, id = "proven_tip_age", label = "Proven tip age, s ($${PROP('Dim.oxide.l1_observer.deployment_label')})" }],
            [{ expression = local.observer_search.proven_tip_overdue, id = "proven_tip_overdue", label = "Proven tip overdue, s ($${PROP('Dim.oxide.l1_observer.deployment_label')})" }],
            [{ expression = local.observer_search.finalized_tip_age, id = "finalized_tip_age", label = "Finalized tip age, s ($${PROP('Dim.oxide.l1_observer.deployment_label')})" }],
            [{ expression = local.observer_search.proven_tip_block, id = "proven_tip_block", label = "Proven tip block ($${PROP('Dim.oxide.l1_observer.deployment_label')})" }],
          ]
          yAxis = { left = { min = 0, showUnits = false } }
        }
      },
      {
        type   = "metric"
        x      = 12
        y      = 31
        width  = 12
        height = 6
        properties = {
          title     = "Unclaimed withdrawals"
          region    = var.region
          period    = 300
          view      = "singleValue"
          sparkline = true
          metrics = [
            [{ expression = local.observer_search.unclaimed, id = "unclaimed", label = "Unclaimed ($${PROP('Dim.oxide.l1_observer.deployment_label')})" }],
            [{ expression = local.observer_search.unclaimed_volume, id = "unclaimed_volume", label = "Unclaimed volume ($${PROP('Dim.oxide.l1_observer.deployment_label')}, $${PROP('Dim.oxide.l1_observer.token_symbol')})" }],
            [{ expression = local.observer_search.unclaimed_oldest, id = "unclaimed_oldest", label = "Oldest unclaimed, s ($${PROP('Dim.oxide.l1_observer.deployment_label')})" }],
          ]
          yAxis = { left = { min = 0, showUnits = false } }
        }
      },
      {
        type   = "metric"
        x      = 0
        y      = 37
        width  = 12
        height = 6
        properties = {
          title     = "Unswept SIPAs"
          region    = var.region
          period    = 300
          view      = "singleValue"
          sparkline = true
          metrics = [
            [{ expression = local.observer_search.sweeps_open, id = "sweeps_open", label = "Open ($${PROP('Dim.oxide.l1_observer.deployment_label')})" }],
            [{ expression = local.observer_search.sweeps_unswept, id = "sweeps_unswept", label = "Unswept ($${PROP('Dim.oxide.l1_observer.deployment_label')})" }],
            [{ expression = local.observer_search.sweeps_oldest, id = "sweeps_oldest", label = "Oldest unswept, s ($${PROP('Dim.oxide.l1_observer.deployment_label')})" }],
          ]
          yAxis = { left = { min = 0, showUnits = false } }
        }
      },
    ]
  })
}
