# ---------- L1 observer dashboard ----------

locals {
  l1_observer_dimensions         = "\"deployment.environment.name\", \"service.name\", \"service.version\""
  l1_observer_balance_dimensions = "\"deployment.environment.name\", \"oxide.l1_observer.token_symbol\", \"service.name\""
  l1_observer_label_dimensions   = "\"deployment.environment.name\", \"oxide.l1_observer.deployment_label\", \"service.name\""
  l1_observer_escrow_dimensions  = "\"deployment.environment.name\", \"oxide.l1_observer.deployment_label\", \"oxide.l1_observer.portal_address\", \"oxide.l1_observer.token_symbol\", \"service.name\""
  l1_observer_kind_dimensions    = "\"deployment.environment.name\", \"oxide.l1_observer.deployment_label\", \"oxide.l1_observer.operation_kind\", \"oxide.l1_observer.token_symbol\", \"service.name\""
  l1_observer_portal_dimensions  = "\"deployment.environment.name\", \"oxide.l1_observer.deployment_label\", \"oxide.l1_observer.portal_address\", \"service.name\""
  l1_observer_flow_dimensions    = "\"deployment.environment.name\", \"oxide.l1_observer.deployment_label\", \"oxide.l1_observer.operation_kind\", \"oxide.l1_observer.portal_address\", \"service.name\""
  l1_observer_filter             = "\"service.name\"=\"oxide-l1-observer\" \"deployment.environment.name\"=\"${var.deployment_env_name}\""

  l1_observer_search = {
    portal_total       = "SEARCH('{Oxide,${local.l1_observer_balance_dimensions}} MetricName=\"oxide.l1_observer.portal_escrow_balance\" ${local.l1_observer_filter}', 'Maximum', 300)"
    sipa_deployed      = "SEARCH('{Oxide,${local.l1_observer_dimensions}} MetricName=\"oxide.l1_observer.sipa.deployed\" ${local.l1_observer_filter}', 'Maximum', 300)"
    accounts           = "SEARCH('{Oxide,${local.l1_observer_dimensions}} MetricName=\"oxide.l1_observer.account.deployed\" ${local.l1_observer_filter}', 'Maximum', 300)"
    frozen_portals     = "SEARCH('{Oxide,${local.l1_observer_dimensions}} MetricName=\"oxide.l1_observer.portal.frozen\" ${local.l1_observer_filter}', 'Maximum', 300)"
    deposit_subsidy    = "SEARCH('{Oxide,${local.l1_observer_balance_dimensions}} MetricName=\"oxide.l1_observer.deposit_subsidy.balance\" ${local.l1_observer_filter}', 'Maximum', 300)"
    withdrawal_subsidy = "SEARCH('{Oxide,${local.l1_observer_balance_dimensions}} MetricName=\"oxide.l1_observer.withdrawal_subsidy.balance\" ${local.l1_observer_filter}', 'Maximum', 300)"
    prover_subsidy     = "SEARCH('{Oxide,${local.l1_observer_balance_dimensions}} MetricName=\"oxide.l1_observer.prover_subsidy.balance\" ${local.l1_observer_filter}', 'Maximum', 300)"
    fpc_balance        = "SEARCH('{Oxide,${local.l1_observer_balance_dimensions}} MetricName=\"oxide.l1_observer.fpc_funder.balance\" ${local.l1_observer_filter}', 'Maximum', 300)"
    fpc_bounty         = "SEARCH('{Oxide,${local.l1_observer_balance_dimensions}} MetricName=\"oxide.l1_observer.fpc_funder.bounty\" ${local.l1_observer_filter}', 'Maximum', 300)"
    deposit_count      = "SEARCH('{Oxide,${local.l1_observer_dimensions}} MetricName=\"oxide.l1_observer.portal.deposit.count\" ${local.l1_observer_filter}', 'Maximum', 300)"
    deposit_volume     = "SEARCH('{Oxide,${local.l1_observer_balance_dimensions}} MetricName=\"oxide.l1_observer.portal.deposit.volume\" ${local.l1_observer_filter}', 'Maximum', 300)"
    withdrawal_count   = "SEARCH('{Oxide,${local.l1_observer_dimensions}} MetricName=\"oxide.l1_observer.portal.withdrawal.count\" ${local.l1_observer_filter}', 'Maximum', 300)"
    withdrawal_volume  = "SEARCH('{Oxide,${local.l1_observer_balance_dimensions}} MetricName=\"oxide.l1_observer.portal.withdrawal.volume\" ${local.l1_observer_filter}', 'Maximum', 300)"
    refund_count       = "SEARCH('{Oxide,${local.l1_observer_dimensions}} MetricName=\"oxide.l1_observer.portal.refund.count\" ${local.l1_observer_filter}', 'Maximum', 300)"
    refund_volume      = "SEARCH('{Oxide,${local.l1_observer_balance_dimensions}} MetricName=\"oxide.l1_observer.portal.refund.volume\" ${local.l1_observer_filter}', 'Maximum', 300)"
    tip_count          = "SEARCH('{Oxide,${local.l1_observer_dimensions}} MetricName=\"oxide.l1_observer.portal.tip_released.count\" ${local.l1_observer_filter}', 'Maximum', 300)"
    tip_volume         = "SEARCH('{Oxide,${local.l1_observer_balance_dimensions}} MetricName=\"oxide.l1_observer.portal.tip_released.volume\" ${local.l1_observer_filter}', 'Maximum', 300)"
    registration_count = "SEARCH('{Oxide,${local.l1_observer_dimensions}} MetricName=\"oxide.l1_observer.registration.count\" ${local.l1_observer_filter}', 'Maximum', 300)"
    registration_fees  = "SEARCH('{Oxide,${local.l1_observer_balance_dimensions}} MetricName=\"oxide.l1_observer.registration.fees\" ${local.l1_observer_filter}', 'Maximum', 300)"
    proven_tip_age     = "SEARCH('{Oxide,${local.l1_observer_label_dimensions}} MetricName=\"oxide.l1_observer.l2.proven_tip_age\" ${local.l1_observer_filter}', 'Maximum', 300)"
    proven_tip_overdue = "SEARCH('{Oxide,${local.l1_observer_label_dimensions}} MetricName=\"oxide.l1_observer.l2.proven_tip_overdue\" ${local.l1_observer_filter}', 'Maximum', 300)"
    finalized_tip_age  = "SEARCH('{Oxide,${local.l1_observer_label_dimensions}} MetricName=\"oxide.l1_observer.l2.finalized_tip_age\" ${local.l1_observer_filter}', 'Maximum', 300)"
    proven_tip_block   = "SEARCH('{Oxide,${local.l1_observer_label_dimensions}} MetricName=\"oxide.l1_observer.l2.proven_tip_block\" ${local.l1_observer_filter}', 'Maximum', 300)"
    unclaimed          = "SEARCH('{Oxide,${local.l1_observer_label_dimensions}} MetricName=\"oxide.l1_observer.withdrawal.unclaimed\" ${local.l1_observer_filter}', 'Maximum', 300)"
    unclaimed_oldest   = "SEARCH('{Oxide,${local.l1_observer_label_dimensions}} MetricName=\"oxide.l1_observer.withdrawal.unclaimed_oldest_age\" ${local.l1_observer_filter}', 'Maximum', 300)"
    claimable          = "SEARCH('{Oxide,${local.l1_observer_label_dimensions}} MetricName=\"oxide.l1_observer.withdrawal.claimable_unclaimed\" ${local.l1_observer_filter}', 'Maximum', 300)"
    claimable_oldest   = "SEARCH('{Oxide,${local.l1_observer_label_dimensions}} MetricName=\"oxide.l1_observer.withdrawal.claimable_unclaimed_oldest_age\" ${local.l1_observer_filter}', 'Maximum', 300)"
    unproven           = "SEARCH('{Oxide,${local.l1_observer_label_dimensions}} MetricName=\"oxide.l1_observer.withdrawal.unproven\" ${local.l1_observer_filter}', 'Maximum', 300)"
    unproven_oldest    = "SEARCH('{Oxide,${local.l1_observer_label_dimensions}} MetricName=\"oxide.l1_observer.withdrawal.unproven_oldest_age\" ${local.l1_observer_filter}', 'Maximum', 300)"
    unmatched          = "SEARCH('{Oxide,${local.l1_observer_label_dimensions}} MetricName=\"oxide.l1_observer.withdrawal.unmatched\" ${local.l1_observer_filter}', 'Maximum', 300)"
    escrow_unexplained = "SEARCH('{Oxide,${local.l1_observer_escrow_dimensions}} MetricName=\"oxide.l1_observer.portal.escrow_unexplained\" ${local.l1_observer_filter}', 'Minimum', 300)"
    sweeps_open        = "SEARCH('{Oxide,${local.l1_observer_label_dimensions}} MetricName=\"oxide.l1_observer.sipa_sweep.open\" ${local.l1_observer_filter}', 'Maximum', 300)"
    sweeps_unswept     = "SEARCH('{Oxide,${local.l1_observer_label_dimensions}} MetricName=\"oxide.l1_observer.sipa_sweep.unswept\" ${local.l1_observer_filter}', 'Maximum', 300)"
    sweeps_dust        = "SEARCH('{Oxide,${local.l1_observer_label_dimensions}} MetricName=\"oxide.l1_observer.sipa_sweep.dust\" ${local.l1_observer_filter}', 'Maximum', 300)"
    sweeps_stranded    = "SEARCH('{Oxide,${local.l1_observer_label_dimensions}} MetricName=\"oxide.l1_observer.sipa_sweep.stranded\" ${local.l1_observer_filter}', 'Maximum', 300)"
    sweeps_oldest      = "SEARCH('{Oxide,${local.l1_observer_label_dimensions}} MetricName=\"oxide.l1_observer.sipa_sweep.unswept_oldest_age\" ${local.l1_observer_filter}', 'Maximum', 300)"
    escrows_unexecuted = "SEARCH('{Oxide,${local.l1_observer_label_dimensions}} MetricName=\"oxide.l1_observer.swap_escrow.unexecuted\" ${local.l1_observer_filter}', 'Maximum', 300)"
    escrows_capped     = "SEARCH('{Oxide,${local.l1_observer_label_dimensions}} MetricName=\"oxide.l1_observer.swap_escrow.capped\" ${local.l1_observer_filter}', 'Maximum', 300)"
    escrow_factories   = "SEARCH('{Oxide,${local.l1_observer_label_dimensions}} MetricName=\"oxide.l1_observer.swap_escrow.factories\" ${local.l1_observer_filter}', 'Minimum', 300)"
    sweeps_metadata    = "SEARCH('{Oxide,${local.l1_observer_label_dimensions}} MetricName=\"oxide.l1_observer.migration.sweep_pending\" ${local.l1_observer_filter}', 'Maximum', 300)"
    refund_pending     = "SEARCH('{Oxide,${local.l1_observer_label_dimensions}} MetricName=\"oxide.l1_observer.migration.refund_pending\" ${local.l1_observer_filter}', 'Maximum', 300)"
    frozen_items       = "SEARCH('{Oxide,${local.l1_observer_portal_dimensions}} MetricName=\"oxide.l1_observer.migration.frozen_items\" ${local.l1_observer_filter}', 'Maximum', 300)"
    unprocessed        = "SEARCH('{Oxide,${local.l1_observer_portal_dimensions}} MetricName=\"oxide.l1_observer.migration.unprocessed_deposits\" ${local.l1_observer_filter}', 'Maximum', 300)"
    refunded_items     = "SEARCH('{Oxide,${local.l1_observer_flow_dimensions}} MetricName=\"oxide.l1_observer.migration.refunded_items\" ${local.l1_observer_filter}', 'Maximum', 300)"
    l1_base_fee        = "SEARCH('{Oxide,${local.l1_observer_dimensions}} MetricName=\"oxide.l1_observer.l1.base_fee_gwei\" ${local.l1_observer_filter}', 'Maximum', 300)"
    l1_priority_fee    = "SEARCH('{Oxide,${local.l1_observer_dimensions}} MetricName=\"oxide.l1_observer.l1.priority_fee_gwei\" ${local.l1_observer_filter}', 'Maximum', 300)"
    relayer_min_tip    = "SEARCH('{Oxide,${local.l1_observer_kind_dimensions}} MetricName=\"oxide.l1_observer.relayer.min_tip\" ${local.l1_observer_filter}', 'Maximum', 300)"
    relayer_break_even = "SEARCH('{Oxide,${local.l1_observer_kind_dimensions}} MetricName=\"oxide.l1_observer.relayer.break_even_gwei\" ${local.l1_observer_filter}', 'Minimum', 300)"
    fee_headroom       = "SEARCH('{Oxide,${local.l1_observer_label_dimensions}} MetricName=\"oxide.l1_observer.claim_fpc.fee_headroom\" ${local.l1_observer_filter}', 'Minimum', 300)"
  }
}

resource "aws_cloudwatch_dashboard" "l1_observer" {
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
            "**L2 tips** show, per manifest label, the age of the proven and finalized L2 tips of its rollup, from their block timestamps. **Overdue** is the part of the proven tip age beyond the proof submission window of the rollup, and it is zero while the rollup proves on time. A user can claim a withdrawal on L1 only after the rollup proves its initiation block.",
            "**Unclaimed withdrawals** are proven L2 withdrawals of a label whose withdrawal id is not spent on its portal after the observer's stuck threshold (2 hours by default). The observer scans the last 20,000 L2 blocks below the proven tip, and up to the checkpointed tip. On a frozen portal it scans only up to the freeze checkpoint. **Claimable** counts the same withdrawals from the L1 proof of their checkpoint. **Unproven** counts withdrawals above the proven tip.",
            "**Unswept SIPAs** are SIPAs of a label with a sweep broadcast on L2 that still hold a balance. **Open** counts every such SIPA; **unswept** counts those older than the observer's stuck threshold (1 hour by default) from the broadcast. **Dust** counts SIPAs whose balance is at or below their deposit fee; no sweep can execute for them, so they never count as unswept. A sweep broadcast before funding counts only once the SIPA holds a balance. The observer learns a sweep only while the node still holds the broadcast tx, so a broadcast that finalizes during an observer outage is not counted.",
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
            [{ expression = local.l1_observer_search.portal_total, id = "total", label = "All portals ($${PROP('Dim.oxide.l1_observer.token_symbol')})" }],
            [{ expression = local.l1_observer_search.escrow_unexplained, id = "escrow_unexplained", label = "Unexplained escrow change ($${PROP('Dim.oxide.l1_observer.deployment_label')}, $${PROP('Dim.oxide.l1_observer.portal_address')}, $${PROP('Dim.oxide.l1_observer.token_symbol')})" }],
          ]
          yAxis = { left = { showUnits = false } }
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
            [{ expression = local.l1_observer_search.sipa_deployed, id = "sipas_raw", visible = false }],
            [{ expression = "MAX(sipas_raw)", id = "sipas", label = "SIPA contracts" }],
            [{ expression = local.l1_observer_search.accounts, id = "accounts_raw", visible = false }],
            [{ expression = "MAX(accounts_raw)", id = "accounts", label = "ERC-4337 accounts" }],
            [{ expression = local.l1_observer_search.frozen_portals, id = "frozen_raw", visible = false }],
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
            [{ expression = local.l1_observer_search.deposit_subsidy, id = "deposit_subsidy", label = "Deposit subsidy ($${PROP('Dim.oxide.l1_observer.token_symbol')})" }],
            [{ expression = local.l1_observer_search.withdrawal_subsidy, id = "withdrawal_subsidy", label = "Withdrawal subsidy ($${PROP('Dim.oxide.l1_observer.token_symbol')})" }],
            [{ expression = local.l1_observer_search.prover_subsidy, id = "prover_subsidy", label = "Prover subsidy ($${PROP('Dim.oxide.l1_observer.token_symbol')})" }],
            [{ expression = local.l1_observer_search.fpc_balance, id = "fpc_balance", label = "FPC funder balance ($${PROP('Dim.oxide.l1_observer.token_symbol')})" }],
            [{ expression = local.l1_observer_search.fpc_bounty, id = "fpc_bounty", label = "FPC caller bounty ($${PROP('Dim.oxide.l1_observer.token_symbol')})" }],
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
            [{ expression = local.l1_observer_search.deposit_count, id = "deposit_count_raw", visible = false }],
            [{ expression = "MAX(deposit_count_raw)", id = "deposit_count", label = "Deposits" }],
            [{ expression = local.l1_observer_search.withdrawal_count, id = "withdrawal_count_raw", visible = false }],
            [{ expression = "MAX(withdrawal_count_raw)", id = "withdrawal_count", label = "Withdrawals" }],
            [{ expression = local.l1_observer_search.refund_count, id = "refund_count_raw", visible = false }],
            [{ expression = "MAX(refund_count_raw)", id = "refund_count", label = "Refunds" }],
            [{ expression = local.l1_observer_search.tip_count, id = "tip_count_raw", visible = false }],
            [{ expression = "MAX(tip_count_raw)", id = "tip_count", label = "Tip releases" }],
            [{ expression = local.l1_observer_search.registration_count, id = "registration_count_raw", visible = false }],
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
            [{ expression = local.l1_observer_search.deposit_volume, id = "deposit_volume", label = "Net deposits ($${PROP('Dim.oxide.l1_observer.token_symbol')})" }],
            [{ expression = local.l1_observer_search.withdrawal_volume, id = "withdrawal_volume", label = "Net withdrawals ($${PROP('Dim.oxide.l1_observer.token_symbol')})" }],
            [{ expression = local.l1_observer_search.refund_volume, id = "refund_volume", label = "Net refunds ($${PROP('Dim.oxide.l1_observer.token_symbol')})" }],
            [{ expression = local.l1_observer_search.tip_volume, id = "tip_volume", label = "Tips released ($${PROP('Dim.oxide.l1_observer.token_symbol')})" }],
            [{ expression = local.l1_observer_search.registration_fees, id = "registration_fees", label = "Registration fees ($${PROP('Dim.oxide.l1_observer.token_symbol')})" }],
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
            [{ expression = local.l1_observer_search.portal_total, id = "total_history", label = "All portals ($${PROP('Dim.oxide.l1_observer.token_symbol')})" }],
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
            [{ expression = local.l1_observer_search.deposit_subsidy, id = "deposit_subsidy_history", label = "Deposit subsidy ($${PROP('Dim.oxide.l1_observer.token_symbol')})" }],
            [{ expression = local.l1_observer_search.withdrawal_subsidy, id = "withdrawal_subsidy_history", label = "Withdrawal subsidy ($${PROP('Dim.oxide.l1_observer.token_symbol')})" }],
            [{ expression = local.l1_observer_search.prover_subsidy, id = "prover_subsidy_history", label = "Prover subsidy ($${PROP('Dim.oxide.l1_observer.token_symbol')})" }],
            [{ expression = local.l1_observer_search.fpc_balance, id = "fpc_balance_history", label = "FPC funder ($${PROP('Dim.oxide.l1_observer.token_symbol')})" }],
            [{ expression = local.l1_observer_search.fpc_bounty, id = "fpc_bounty_history", label = "FPC bounty ($${PROP('Dim.oxide.l1_observer.token_symbol')})" }],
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
            [{ expression = local.l1_observer_search.sipa_deployed, id = "sipas_history_raw", visible = false }],
            [{ expression = "MAX(sipas_history_raw)", id = "sipas_history", label = "SIPA contracts" }],
            [{ expression = local.l1_observer_search.accounts, id = "accounts_history_raw", visible = false }],
            [{ expression = "MAX(accounts_history_raw)", id = "accounts_history", label = "ERC-4337 accounts" }],
            [{ expression = local.l1_observer_search.frozen_portals, id = "frozen_history_raw", visible = false }],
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
            [{ expression = local.l1_observer_search.proven_tip_age, id = "proven_tip_age", label = "Proven tip age, s ($${PROP('Dim.oxide.l1_observer.deployment_label')})" }],
            [{ expression = local.l1_observer_search.proven_tip_overdue, id = "proven_tip_overdue", label = "Proven tip overdue, s ($${PROP('Dim.oxide.l1_observer.deployment_label')})" }],
            [{ expression = local.l1_observer_search.finalized_tip_age, id = "finalized_tip_age", label = "Finalized tip age, s ($${PROP('Dim.oxide.l1_observer.deployment_label')})" }],
            [{ expression = local.l1_observer_search.proven_tip_block, id = "proven_tip_block", label = "Proven tip block ($${PROP('Dim.oxide.l1_observer.deployment_label')})" }],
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
            [{ expression = local.l1_observer_search.unclaimed, id = "unclaimed", label = "Unclaimed ($${PROP('Dim.oxide.l1_observer.deployment_label')})" }],
            [{ expression = local.l1_observer_search.unclaimed_oldest, id = "unclaimed_oldest", label = "Oldest unclaimed, s ($${PROP('Dim.oxide.l1_observer.deployment_label')})" }],
            [{ expression = local.l1_observer_search.claimable, id = "claimable", label = "Claimable unclaimed ($${PROP('Dim.oxide.l1_observer.deployment_label')})" }],
            [{ expression = local.l1_observer_search.claimable_oldest, id = "claimable_oldest", label = "Oldest claimable, s since proof ($${PROP('Dim.oxide.l1_observer.deployment_label')})" }],
            [{ expression = local.l1_observer_search.unproven, id = "unproven", label = "Unproven ($${PROP('Dim.oxide.l1_observer.deployment_label')})" }],
            [{ expression = local.l1_observer_search.unproven_oldest, id = "unproven_oldest", label = "Oldest unproven, s ($${PROP('Dim.oxide.l1_observer.deployment_label')})" }],
            [{ expression = local.l1_observer_search.refund_pending, id = "refund_pending", label = "Pending migration refunds ($${PROP('Dim.oxide.l1_observer.deployment_label')})" }],
            [{ expression = local.l1_observer_search.unmatched, id = "unmatched", label = "Paid with no L2 burn ($${PROP('Dim.oxide.l1_observer.deployment_label')})" }],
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
          title     = "Unswept SIPAs and unexecuted escrows"
          region    = var.region
          period    = 300
          view      = "singleValue"
          sparkline = true
          metrics = [
            [{ expression = local.l1_observer_search.sweeps_open, id = "sweeps_open", label = "Open ($${PROP('Dim.oxide.l1_observer.deployment_label')})" }],
            [{ expression = local.l1_observer_search.sweeps_unswept, id = "sweeps_unswept", label = "Unswept ($${PROP('Dim.oxide.l1_observer.deployment_label')})" }],
            [{ expression = local.l1_observer_search.sweeps_dust, id = "sweeps_dust", label = "Dust ($${PROP('Dim.oxide.l1_observer.deployment_label')})" }],
            [{ expression = local.l1_observer_search.sweeps_stranded, id = "sweeps_stranded", label = "Stranded ($${PROP('Dim.oxide.l1_observer.deployment_label')})" }],
            [{ expression = local.l1_observer_search.sweeps_metadata, id = "sweeps_metadata", label = "UpdateMetadata unswept ($${PROP('Dim.oxide.l1_observer.deployment_label')})" }],
            [{ expression = local.l1_observer_search.sweeps_oldest, id = "sweeps_oldest", label = "Oldest unswept, s ($${PROP('Dim.oxide.l1_observer.deployment_label')})" }],
            [{ expression = local.l1_observer_search.escrows_unexecuted, id = "escrows_unexecuted", label = "Unexecuted escrows ($${PROP('Dim.oxide.l1_observer.deployment_label')})" }],
            [{ expression = local.l1_observer_search.escrows_capped, id = "escrows_capped", label = "Capped escrow rows ($${PROP('Dim.oxide.l1_observer.deployment_label')})" }],
            [{ expression = local.l1_observer_search.escrow_factories, id = "escrow_factories", label = "Escrow factories ($${PROP('Dim.oxide.l1_observer.deployment_label')})" }],
          ]
          yAxis = { left = { min = 0, showUnits = false } }
        }
      },
      {
        type   = "metric"
        x      = 12
        y      = 37
        width  = 12
        height = 6
        properties = {
          title  = "Network fees"
          region = var.region
          period = 300
          view   = "timeSeries"
          metrics = [
            [{ expression = local.l1_observer_search.l1_base_fee, id = "l1_base_fee_raw", visible = false }],
            [{ expression = "MAX(l1_base_fee_raw)", id = "l1_base_fee", label = "L1 base fee, gwei" }],
            [{ expression = local.l1_observer_search.l1_priority_fee, id = "l1_priority_fee_raw", visible = false }],
            [{ expression = "MAX(l1_priority_fee_raw)", id = "l1_priority_fee", label = "L1 priority fee, gwei" }],
            [{ expression = local.l1_observer_search.relayer_break_even, id = "relayer_break_even", label = "Break-even base fee ($${PROP('Dim.oxide.l1_observer.deployment_label')} $${PROP('Dim.oxide.l1_observer.token_symbol')} $${PROP('Dim.oxide.l1_observer.operation_kind')}), gwei" }],
            [{ expression = local.l1_observer_search.fee_headroom, id = "fee_headroom", label = "ClaimFPC fee headroom ($${PROP('Dim.oxide.l1_observer.deployment_label')})", yAxis = "right" }],
          ]
          yAxis = { left = { min = 0, showUnits = false }, right = { min = 0, showUnits = false } }
        }
      },
      {
        type   = "metric"
        x      = 0
        y      = 43
        width  = 12
        height = 6
        properties = {
          title  = "Relayer minimum tips"
          region = var.region
          period = 300
          view   = "timeSeries"
          metrics = [
            [{ expression = local.l1_observer_search.relayer_min_tip, id = "relayer_min_tip", label = "Minimum tip ($${PROP('Dim.oxide.l1_observer.deployment_label')} $${PROP('Dim.oxide.l1_observer.token_symbol')} $${PROP('Dim.oxide.l1_observer.operation_kind')}), tokens" }],
          ]
          yAxis = { left = { min = 0, showUnits = false } }
        }
      },
      {
        type   = "metric"
        x      = 12
        y      = 43
        width  = 12
        height = 6
        properties = {
          title  = "Migration progress"
          region = var.region
          period = 300
          view   = "timeSeries"
          metrics = [
            [{ expression = local.l1_observer_search.frozen_items, id = "frozen_items", label = "Frozen items ($${PROP('Dim.oxide.l1_observer.deployment_label')} $${PROP('Dim.oxide.l1_observer.portal_address')})" }],
            [{ expression = local.l1_observer_search.unprocessed, id = "unprocessed", label = "Unprocessed deposits ($${PROP('Dim.oxide.l1_observer.deployment_label')} $${PROP('Dim.oxide.l1_observer.portal_address')})" }],
            [{ expression = local.l1_observer_search.refunded_items, id = "refunded_items", label = "Refunded items ($${PROP('Dim.oxide.l1_observer.deployment_label')} $${PROP('Dim.oxide.l1_observer.portal_address')} $${PROP('Dim.oxide.l1_observer.operation_kind')})" }],
          ]
          yAxis = { left = { min = 0, showUnits = false } }
        }
      },
    ]
  })
}
