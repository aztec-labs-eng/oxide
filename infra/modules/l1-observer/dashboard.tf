# ---------- L1 observer dashboard ----------

locals {
  l1_observer_dimensions     = "\"deployment.environment.name\", \"service.name\", \"service.version\""
  l1_observer_filter         = "\"service.name\"=\"oxide-l1-observer\" \"deployment.environment.name\"=\"${var.deployment_env_name}\""
  l1_observer_dust_threshold = 0.000001

  l1_observer_search = {
    portal_total   = "SEARCH('{Oxide,${local.l1_observer_dimensions}} MetricName=\"oxide.l1_observer.portal_escrow_balance\" ${local.l1_observer_filter}', 'Maximum', 300)"
    portal_active  = "SEARCH('{Oxide,${local.l1_observer_dimensions}} MetricName=\"oxide.l1_observer.active_portal_escrow_balance\" ${local.l1_observer_filter}', 'Maximum', 300)"
    portal_retired = "SEARCH('{Oxide,${local.l1_observer_dimensions}} MetricName=\"oxide.l1_observer.retired_portal_escrow_balance\" ${local.l1_observer_filter}', 'Maximum', 300)"
    sipa_deployed  = "SEARCH('{Oxide,${local.l1_observer_dimensions}} MetricName=\"oxide.l1_observer.sipa.deployed\" ${local.l1_observer_filter}', 'Maximum', 300)"
    accounts       = "SEARCH('{Oxide,${local.l1_observer_dimensions}} MetricName=\"oxide.l1_observer.account.deployed\" ${local.l1_observer_filter}', 'Maximum', 300)"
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
        height = 5
        properties = {
          markdown = join("\n\n", [
            "## Oxide L1 protocol (${var.deployment_env_name})",
            "**Portal balances** are denominated in **${var.portal_token_symbol}**, the ERC-20 token escrowed by this environment's Oxide portals. **All portals** is the sum of unique active and retired portal contracts. **Active portals** serve at least one current deployment version. **Retired portals** are historical contracts that no current version uses. Balances below ${local.l1_observer_dust_threshold} ${var.portal_token_symbol} display as zero.",
            "**Deployed SIPAs** are Segregated Incoming Payment Address contracts used for private deposits and registration. The value excludes resolved or funded SIPA addresses that do not have contract code. **Deployed accounts** are Oxide ERC-4337 smart-account contracts.",
          ])
        }
      },
      {
        type   = "metric"
        x      = 0
        y      = 5
        width  = 16
        height = 6
        properties = {
          title     = "Current portal balances (${var.portal_token_symbol})"
          region    = var.region
          period    = 300
          view      = "singleValue"
          sparkline = true
          metrics = [
            [{ expression = local.l1_observer_search.portal_total, id = "total_raw", visible = false }],
            [{ expression = "IF(MAX(total_raw) < ${local.l1_observer_dust_threshold}, 0, MAX(total_raw))", id = "total", label = "All portals" }],
            [{ expression = local.l1_observer_search.portal_active, id = "active_raw", visible = false }],
            [{ expression = "IF(MAX(active_raw) < ${local.l1_observer_dust_threshold}, 0, MAX(active_raw))", id = "active", label = "Active portals" }],
            [{ expression = local.l1_observer_search.portal_retired, id = "retired_raw", visible = false }],
            [{ expression = "IF(MAX(retired_raw) < ${local.l1_observer_dust_threshold}, 0, MAX(retired_raw))", id = "retired", label = "Retired portals" }],
          ]
          yAxis = { left = { min = 0, showUnits = false } }
        }
      },
      {
        type   = "metric"
        x      = 16
        y      = 5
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
          ]
          yAxis = { left = { min = 0, showUnits = false } }
        }
      },
      {
        type   = "metric"
        x      = 0
        y      = 11
        width  = 16
        height = 6
        properties = {
          title  = "Portal balance history"
          region = var.region
          period = 300
          view   = "timeSeries"
          metrics = [
            [{ expression = local.l1_observer_search.portal_total, id = "total_history_raw", visible = false }],
            [{ expression = "IF(MAX(total_history_raw) < ${local.l1_observer_dust_threshold}, 0, MAX(total_history_raw))", id = "total_history", label = "All portals" }],
            [{ expression = local.l1_observer_search.portal_active, id = "active_history_raw", visible = false }],
            [{ expression = "IF(MAX(active_history_raw) < ${local.l1_observer_dust_threshold}, 0, MAX(active_history_raw))", id = "active_history", label = "Active portals" }],
            [{ expression = local.l1_observer_search.portal_retired, id = "retired_history_raw", visible = false }],
            [{ expression = "IF(MAX(retired_history_raw) < ${local.l1_observer_dust_threshold}, 0, MAX(retired_history_raw))", id = "retired_history", label = "Retired portals" }],
          ]
          yAxis = { left = { min = 0, label = var.portal_token_symbol, showUnits = false } }
        }
      },
      {
        type   = "metric"
        x      = 16
        y      = 11
        width  = 8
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
          ]
          yAxis = { left = { min = 0, label = "Deployed contracts", showUnits = false } }
        }
      },
    ]
  })
}
