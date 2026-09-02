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
        height = 2
        properties = {
          markdown = "## L1 observer (${var.deployment_env_name})\nL1 protocol statistics collected every five minutes."
        }
      },
      {
        type   = "metric"
        x      = 0
        y      = 2
        width  = 16
        height = 6
        properties = {
          title  = "Portal escrow balances"
          region = var.region
          period = 300
          view   = "timeSeries"
          metrics = [
            [{ expression = local.l1_observer_search.portal_total, id = "total", label = "total $${PROP('Dim.service.version')}" }],
            [{ expression = local.l1_observer_search.portal_active, id = "active", label = "active $${PROP('Dim.service.version')}" }],
            [{ expression = local.l1_observer_search.portal_retired, id = "retired", label = "retired $${PROP('Dim.service.version')}" }],
          ]
          yAxis = { left = { min = 0 } }
        }
      },
      {
        type   = "metric"
        x      = 16
        y      = 2
        width  = 8
        height = 6
        properties = {
          title  = "Factory deployments"
          region = var.region
          period = 300
          view   = "timeSeries"
          metrics = [
            [{ expression = local.l1_observer_search.sipa_deployed, id = "sipas", label = "SIPAs $${PROP('Dim.service.version')}" }],
            [{ expression = local.l1_observer_search.accounts, id = "accounts", label = "accounts $${PROP('Dim.service.version')}" }],
          ]
          yAxis = { left = { min = 0 } }
        }
      },
      {
        type   = "metric"
        x      = 0
        y      = 8
        width  = 12
        height = 6
        properties = {
          title  = "Lambda invocations and errors"
          region = var.region
          stat   = "Sum"
          period = 300
          view   = "timeSeries"
          metrics = [
            ["AWS/Lambda", "Invocations", "FunctionName", local.name],
            ["AWS/Lambda", "Errors", "FunctionName", local.name],
            ["AWS/Lambda", "Throttles", "FunctionName", local.name],
          ]
          yAxis = { left = { min = 0 } }
        }
      },
      {
        type   = "metric"
        x      = 12
        y      = 8
        width  = 12
        height = 6
        properties = {
          title  = "Collector heartbeat"
          region = var.region
          stat   = "Maximum"
          period = 60
          view   = "timeSeries"
          metrics = [
            ["Oxide/Collector", "otelcol_process_uptime", "deployment.environment.name", var.deployment_env_name],
          ]
        }
      },
    ]
  })
}
