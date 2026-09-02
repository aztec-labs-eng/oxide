# ---------- L1 observer dashboard ----------

locals {
  l1_observer_dimensions = "\"deployment.environment.name\", \"service.name\", \"service.version\""
  l1_observer_filter     = "\"service.name\"=\"oxide-l1-observer\" \"deployment.environment.name\"=\"${var.deployment_env_name}\""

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
            "**Portal balances** are whole units of this environment's portal ERC-20 token. **All portals** is the sum of unique active and retired portal contracts. **Active portals** serve at least one current deployment version. **Retired portals** are historical contracts that no current version uses.",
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
          title     = "Current portal balances (whole tokens)"
          region    = var.region
          period    = 300
          view      = "singleValue"
          sparkline = true
          metrics = [
            [{ expression = local.l1_observer_search.portal_total, id = "total", label = "All portals — $${PROP('Dim.service.version')}" }],
            [{ expression = local.l1_observer_search.portal_active, id = "active", label = "Active portals — $${PROP('Dim.service.version')}" }],
            [{ expression = local.l1_observer_search.portal_retired, id = "retired", label = "Retired portals — $${PROP('Dim.service.version')}" }],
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
            [{ expression = local.l1_observer_search.sipa_deployed, id = "sipas", label = "SIPA contracts — $${PROP('Dim.service.version')}" }],
            [{ expression = local.l1_observer_search.accounts, id = "accounts", label = "ERC-4337 accounts — $${PROP('Dim.service.version')}" }],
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
            [{ expression = local.l1_observer_search.portal_total, id = "total_history", label = "All portals — $${PROP('Dim.service.version')}" }],
            [{ expression = local.l1_observer_search.portal_active, id = "active_history", label = "Active portals — $${PROP('Dim.service.version')}" }],
            [{ expression = local.l1_observer_search.portal_retired, id = "retired_history", label = "Retired portals — $${PROP('Dim.service.version')}" }],
          ]
          yAxis = { left = { min = 0, label = "Whole portal tokens", showUnits = false } }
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
            [{ expression = local.l1_observer_search.sipa_deployed, id = "sipas_history", label = "SIPA contracts — $${PROP('Dim.service.version')}" }],
            [{ expression = local.l1_observer_search.accounts, id = "accounts_history", label = "ERC-4337 accounts — $${PROP('Dim.service.version')}" }],
          ]
          yAxis = { left = { min = 0, label = "Deployed contracts", showUnits = false } }
        }
      },
    ]
  })
}
