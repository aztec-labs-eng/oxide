# ---------- Resolver dashboard ----------

locals {
  resolver_dims_base      = "\"deployment.environment.name\", \"service.name\", \"service.version\""
  resolver_dims_outcome   = "${local.resolver_dims_base}, \"oxide.resolver.outcome\""
  resolver_dims_broadcast = "${local.resolver_dims_base}, \"oxide.resolver.broadcast_outcome\""
  resolver_dims_operation = "${local.resolver_dims_base}, \"oxide.resolver.operation_kind\""
  resolver_dims_state     = "${local.resolver_dims_base}, \"oxide.resolver.sipa_state\""

  gateway_where = "WHERE \"service.name\" = 'oxide-resolver-gateway' AND \"deployment.environment.name\" = '${var.deployment_env_name}'"
  watcher_where = "WHERE \"service.name\" = 'oxide-resolver-watcher' AND \"deployment.environment.name\" = '${var.deployment_env_name}'"

  watcher_log_group = "/oxide/${var.deployment_env_name}/resolver-watcher"

  resolver_mi = {
    resolves_by_outcome   = "SELECT SUM(\"oxide.resolver.resolve.count\") FROM SCHEMA(\"Oxide\", ${local.resolver_dims_outcome}) ${local.gateway_where} GROUP BY \"oxide.resolver.outcome\""
    watcher_age           = "SELECT MAX(\"oxide.resolver.watcher.age\") FROM SCHEMA(\"Oxide\", ${local.resolver_dims_base}) ${local.watcher_where} GROUP BY \"service.version\""
    scan_lag              = "SELECT MAX(\"oxide.resolver.scan.lag\") FROM SCHEMA(\"Oxide\", ${local.resolver_dims_base}) ${local.watcher_where} GROUP BY \"service.version\""
    resolutions_by_state  = "SELECT MAX(\"oxide.resolver.resolutions\") FROM SCHEMA(\"Oxide\", ${local.resolver_dims_state}) ${local.watcher_where} GROUP BY \"oxide.resolver.sipa_state\""
    sipas_funded          = "SELECT SUM(\"oxide.resolver.sipa.funded\") FROM SCHEMA(\"Oxide\", ${local.resolver_dims_base}) ${local.watcher_where} GROUP BY \"service.version\""
    broadcasts_by_outcome = "SELECT SUM(\"oxide.resolver.broadcast.count\") FROM SCHEMA(\"Oxide\", ${local.resolver_dims_broadcast}) ${local.watcher_where} GROUP BY \"oxide.resolver.broadcast_outcome\""
    fee_juice             = "SELECT MIN(\"oxide.resolver.fee_juice_balance\") FROM SCHEMA(\"Oxide\", ${local.resolver_dims_base}) ${local.watcher_where} GROUP BY \"service.version\""
    sdn_list_age          = "SELECT MAX(\"oxide.resolver.sdn_list.age\") FROM SCHEMA(\"Oxide\", ${local.resolver_dims_base}) ${local.watcher_where} GROUP BY \"service.version\""
  }

  # No GROUP BY: one series per deployment env, so one alarm covers every watcher version.
  resolver_alarm_mi = {
    failed_resolves    = "SELECT SUM(\"oxide.resolver.resolve.count\") FROM SCHEMA(\"Oxide\", ${local.resolver_dims_outcome}) ${local.gateway_where} AND \"oxide.resolver.outcome\" != 'success' AND \"oxide.resolver.outcome\" != 'invalid_request' AND \"oxide.resolver.outcome\" != 'rate_limited' AND \"oxide.resolver.outcome\" != 'unknown_name' AND \"oxide.resolver.outcome\" != 'nonce_exhausted'"
    watcher_age        = "SELECT MAX(\"oxide.resolver.watcher.age\") FROM SCHEMA(\"Oxide\", ${local.resolver_dims_base}) ${local.watcher_where}"
    sdn_list_age       = "SELECT MAX(\"oxide.resolver.sdn_list.age\") FROM SCHEMA(\"Oxide\", ${local.resolver_dims_base}) ${local.watcher_where}"
    broadcast_failures = "SELECT SUM(\"oxide.resolver.broadcast.count\") FROM SCHEMA(\"Oxide\", ${local.resolver_dims_broadcast}) ${local.watcher_where} AND \"oxide.resolver.broadcast_outcome\" != 'sent' AND \"oxide.resolver.broadcast_outcome\" != 'dropped' AND \"oxide.resolver.broadcast_outcome\" != 'blocked'"
    sipa_blocked       = "SELECT SUM(\"oxide.resolver.broadcast.count\") FROM SCHEMA(\"Oxide\", ${local.resolver_dims_broadcast}) ${local.watcher_where} AND \"oxide.resolver.broadcast_outcome\" = 'blocked'"
    fee_juice          = "SELECT MIN(\"oxide.resolver.fee_juice_balance\") FROM SCHEMA(\"Oxide\", ${local.resolver_dims_base}) ${local.watcher_where}"
    unswept_age        = "SELECT MAX(\"oxide.resolver.unswept.oldest_age\") FROM SCHEMA(\"Oxide\", ${local.resolver_dims_base}) ${local.watcher_where}"
    withdrawal_age     = "SELECT MAX(\"oxide.resolver.operation.oldest_age\") FROM SCHEMA(\"Oxide\", ${local.resolver_dims_operation}) ${local.watcher_where} AND \"oxide.resolver.operation_kind\" = 'withdrawal'"
    swap_age           = "SELECT MAX(\"oxide.resolver.operation.oldest_age\") FROM SCHEMA(\"Oxide\", ${local.resolver_dims_operation}) ${local.watcher_where} AND \"oxide.resolver.operation_kind\" = 'swap'"
    unverified_ops     = "SELECT MAX(\"oxide.resolver.operation.open\") FROM SCHEMA(\"Oxide\", ${local.resolver_dims_operation}) ${local.watcher_where} AND \"oxide.resolver.operation_kind\" = 'unverified'"
    monitor_age        = "SELECT MAX(\"oxide.resolver.operation_monitor.age\") FROM SCHEMA(\"Oxide\", ${local.resolver_dims_base}) ${local.watcher_where}"
  }

  # CloudWatch allows one Metrics Insights query per widget; the combined durations widget needs two, so it uses SEARCH.
  gateway_search_filter = "\"service.name\"=\"oxide-resolver-gateway\" \"deployment.environment.name\"=\"${var.deployment_env_name}\""

  resolver_search = {
    resolve_duration = "SEARCH('{Oxide,\"deployment.environment.name\",\"oxide.resolver.outcome\",\"service.name\",\"service.version\"} MetricName=\"oxide.resolver.resolve.duration\" ${local.gateway_search_filter}', 'Average', 60)"
    proof_duration   = "SEARCH('{Oxide,\"deployment.environment.name\",\"service.name\",\"service.version\"} MetricName=\"oxide.resolver.proof.duration\" ${local.gateway_search_filter}', 'Average', 60)"
  }
}

resource "aws_cloudwatch_dashboard" "resolver" {
  dashboard_name = "oxide-resolver-${var.deployment_env_name}"

  dashboard_body = jsonencode({
    widgets = [
      {
        type   = "text"
        x      = 0
        y      = 0
        width  = 24
        height = 2
        properties = {
          markdown = join(" ", [
            "## Resolver (${var.deployment_env_name})",
            "Gateway (CCIP resolves + proofs, Lambda) and deposit watcher.",
          ])
        }
      },
      {
        type   = "metric"
        x      = 0
        y      = 2
        width  = 12
        height = 6
        properties = {
          title   = "Resolves by outcome (per min)"
          region  = var.region
          period  = 60
          view    = "timeSeries"
          stacked = true
          metrics = [[{ expression = local.resolver_mi.resolves_by_outcome, id = "resolves" }]]
        }
      },
      {
        type   = "metric"
        x      = 12
        y      = 2
        width  = 12
        height = 6
        properties = {
          title  = "Resolve vs proof duration (s, avg)"
          region = var.region
          period = 60
          view   = "timeSeries"
          metrics = [
            [{ expression = local.resolver_search.resolve_duration, id = "rdur", label = "resolve $${PROP('Dim.oxide.resolver.outcome')}" }],
            [{ expression = local.resolver_search.proof_duration, id = "pdur", label = "proof $${PROP('Dim.service.version')}" }],
          ]
          yAxis = { left = { min = 0 } }
        }
      },
      {
        type   = "metric"
        x      = 0
        y      = 8
        width  = 8
        height = 6
        properties = {
          title  = "Rate limiter unavailable (log filter; existing alarm source)"
          region = var.region
          stat   = "Sum"
          period = 300
          view   = "timeSeries"
          metrics = [
            ["Oxide/ResolverGateway", "RateLimiterUnavailable"],
          ]
        }
      },
      {
        type   = "metric"
        x      = 8
        y      = 8
        width  = 8
        height = 6
        properties = {
          title  = "Gateway Lambda: invocations / errors / throttles"
          region = var.region
          stat   = "Sum"
          period = 60
          view   = "timeSeries"
          metrics = [
            ["AWS/Lambda", "Invocations", "FunctionName", local.function_name],
            ["AWS/Lambda", "Errors", "FunctionName", local.function_name],
            ["AWS/Lambda", "Throttles", "FunctionName", local.function_name],
          ]
        }
      },
      {
        type   = "metric"
        x      = 16
        y      = 8
        width  = 8
        height = 6
        properties = {
          title  = "Gateway Lambda: concurrent executions (MAX)"
          region = var.region
          stat   = "Maximum"
          period = 60
          view   = "timeSeries"
          metrics = [
            ["AWS/Lambda", "ConcurrentExecutions", "FunctionName", local.function_name],
          ]
          yAxis = { left = { min = 0 } }
        }
      },
      {
        type   = "metric"
        x      = 0
        y      = 14
        width  = 8
        height = 6
        properties = {
          title   = "Watcher age (s; flatline growth = stuck)"
          region  = var.region
          period  = 60
          view    = "timeSeries"
          metrics = [[{ expression = local.resolver_mi.watcher_age, id = "age" }]]
          yAxis   = { left = { min = 0 } }
        }
      },
      {
        type   = "metric"
        x      = 8
        y      = 14
        width  = 8
        height = 6
        properties = {
          title   = "L1 scan lag at poll start (blocks)"
          region  = var.region
          period  = 60
          view    = "timeSeries"
          metrics = [[{ expression = local.resolver_mi.scan_lag, id = "lag" }]]
          yAxis   = { left = { min = 0 } }
        }
      },
      {
        type   = "metric"
        x      = 16
        y      = 14
        width  = 8
        height = 6
        properties = {
          title   = "Resolutions by state (funded = unbroadcast backlog)"
          region  = var.region
          period  = 60
          view    = "timeSeries"
          metrics = [[{ expression = local.resolver_mi.resolutions_by_state, id = "res" }]]
          yAxis   = { left = { min = 0 } }
        }
      },
      {
        type   = "metric"
        x      = 0
        y      = 20
        width  = 8
        height = 6
        properties = {
          title   = "SIPAs funded (per min)"
          region  = var.region
          period  = 60
          view    = "timeSeries"
          metrics = [[{ expression = local.resolver_mi.sipas_funded, id = "funded" }]]
        }
      },
      {
        type   = "metric"
        x      = 8
        y      = 20
        width  = 8
        height = 6
        properties = {
          title   = "Broadcasts by outcome (per min)"
          region  = var.region
          period  = 60
          view    = "timeSeries"
          stacked = true
          metrics = [[{ expression = local.resolver_mi.broadcasts_by_outcome, id = "bcast" }]]
        }
      },
      {
        type   = "metric"
        x      = 16
        y      = 20
        width  = 8
        height = 6
        properties = {
          title   = "Resolver L2 fee juice (broadcast fuel, MIN)"
          region  = var.region
          period  = 60
          view    = "timeSeries"
          metrics = [[{ expression = local.resolver_mi.fee_juice, id = "juice" }]]
          yAxis   = { left = { min = 0 } }
        }
      },
      {
        type   = "log"
        x      = 0
        y      = 26
        width  = 12
        height = 8
        properties = {
          title  = "Gateway errors (latest)"
          region = var.region
          view   = "table"
          query  = "SOURCE '${local.log_group}' | fields @timestamp, @message | filter @message like /gateway error|rate limiter|ERROR/ | sort @timestamp desc | limit 50"
        }
      },
      {
        type   = "log"
        x      = 12
        y      = 26
        width  = 12
        height = 8
        properties = {
          title  = "Watcher warnings and errors (latest)"
          region = var.region
          view   = "table"
          query  = "SOURCE '${local.watcher_log_group}' | fields @timestamp, @message | filter @message like /WARN|ERROR/ | sort @timestamp desc | limit 50"
        }
      },
      {
        type   = "metric"
        x      = 0
        y      = 34
        width  = 8
        height = 6
        properties = {
          title   = "SDN list age (s)"
          region  = var.region
          period  = 60
          view    = "timeSeries"
          metrics = [[{ expression = local.resolver_mi.sdn_list_age, id = "sdnage" }]]
          yAxis   = { left = { min = 0 } }
        }
      },
    ]
  })
}
