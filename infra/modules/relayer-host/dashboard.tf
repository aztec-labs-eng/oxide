# ---------- Relayer dashboard ----------
#
# One env-stable dashboard over the Labs relayer's OTel metrics (CloudWatch namespace `Oxide`, written by
# the env's collector). Widgets query with Metrics Insights, so per-version relayers appear and disappear
# with their deploys — the dashboard needs no per-version deploy step.
#
# Reading notes:
#   - Counters are sparse deltas: a quiet relayer publishes nothing, so gaps mean "no work", not "down".
#     Watcher age and the ETH balance gauge export every minute; their silence means missing telemetry.
#   - Tips are whole portal-underlying tokens (deposit sweep rewards + withdrawal tips). Gas is whole ETH
#     from mined receipts. L1 operation payouts are not metered yet (broadcaster-chosen tokens, GK-894).
#   - Gauges pin period 60 so a longer period does not double-count export intervals.

locals {
  # The awsemf dimension sets (see infra/modules/otel-collector/config.yaml.tftpl). Metrics Insights
  # SCHEMA() must list a metric's dimension set exactly.
  relayer_dims_base           = "\"deployment.environment.name\", \"service.name\", \"service.version\""
  relayer_dims_outcome        = "${local.relayer_dims_base}, \"oxide.relayer.outcome\""
  relayer_dims_outcome_reason = "${local.relayer_dims_outcome}, \"oxide.relayer.defer_reason\""
  relayer_dims_subsystem      = "${local.relayer_dims_base}, \"oxide.relayer.subsystem\""
  relayer_dims_stream         = "${local.relayer_dims_base}, \"oxide.relayer.stream\""
  relayer_dims_job_status     = "${local.relayer_dims_base}, \"oxide.relayer.job_status\""

  relayer_where = "WHERE \"service.name\" = 'oxide-relayer' AND \"deployment.environment.name\" = '${var.deployment_env_name}'"

  relayer_mi = {
    sweeps_by_outcome      = "SELECT SUM(\"oxide.relayer.sweep.count\") FROM SCHEMA(\"Oxide\", ${local.relayer_dims_outcome}) ${local.relayer_where} GROUP BY \"oxide.relayer.outcome\""
    l1_ops_by_outcome      = "SELECT SUM(\"oxide.relayer.l1_operation.count\") FROM SCHEMA(\"Oxide\", ${local.relayer_dims_outcome}) ${local.relayer_where} GROUP BY \"oxide.relayer.outcome\""
    withdrawals_by_outcome = "SELECT SUM(\"oxide.relayer.withdrawal.count\") FROM SCHEMA(\"Oxide\", ${local.relayer_dims_outcome}) ${local.relayer_where} GROUP BY \"oxide.relayer.outcome\""
    sweep_defer_reasons    = "SELECT SUM(\"oxide.relayer.sweep.count\") FROM SCHEMA(\"Oxide\", ${local.relayer_dims_outcome_reason}) ${local.relayer_where} GROUP BY \"oxide.relayer.defer_reason\""
    l1_op_defer_reasons    = "SELECT SUM(\"oxide.relayer.l1_operation.count\") FROM SCHEMA(\"Oxide\", ${local.relayer_dims_outcome_reason}) ${local.relayer_where} GROUP BY \"oxide.relayer.defer_reason\""
    withdrawal_jobs        = "SELECT MAX(\"oxide.relayer.withdrawal.jobs\") FROM SCHEMA(\"Oxide\", ${local.relayer_dims_job_status}) ${local.relayer_where} GROUP BY \"oxide.relayer.job_status\""
    sweep_backlog          = "SELECT MAX(\"oxide.relayer.sweep.pending\") FROM SCHEMA(\"Oxide\", ${local.relayer_dims_base}) ${local.relayer_where} GROUP BY \"service.version\""
    l1_op_backlog          = "SELECT MAX(\"oxide.relayer.l1_operation.pending\") FROM SCHEMA(\"Oxide\", ${local.relayer_dims_base}) ${local.relayer_where} GROUP BY \"service.version\""
    watcher_age            = "SELECT MAX(\"oxide.relayer.watcher.age\") FROM SCHEMA(\"Oxide\", ${local.relayer_dims_stream}) ${local.relayer_where} GROUP BY \"service.version\", \"oxide.relayer.stream\""
    gas_spent              = "SELECT SUM(\"oxide.relayer.gas.spent\") FROM SCHEMA(\"Oxide\", ${local.relayer_dims_subsystem}) ${local.relayer_where} GROUP BY \"oxide.relayer.subsystem\""
    tips_received          = "SELECT SUM(\"oxide.relayer.tips.received\") FROM SCHEMA(\"Oxide\", ${local.relayer_dims_subsystem}) ${local.relayer_where} GROUP BY \"oxide.relayer.subsystem\""
    eth_balance            = "SELECT MIN(\"oxide.relayer.eth_balance\") FROM SCHEMA(\"Oxide\", ${local.relayer_dims_base}) ${local.relayer_where} GROUP BY \"service.version\""
    tx_stuck               = "SELECT SUM(\"oxide.relayer.tx.stuck\") FROM SCHEMA(\"Oxide\", ${local.relayer_dims_subsystem}) ${local.relayer_where} GROUP BY \"oxide.relayer.subsystem\""
  }
}

resource "aws_cloudwatch_dashboard" "relayer" {
  dashboard_name = "oxide-relayer-${var.deployment_env_name}"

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
            "## Relayer (${var.deployment_env_name})",
            "All versions of the Labs relayer, via Metrics Insights over the `Oxide` namespace.",
            "Counters are sparse: gaps mean no work. Tips are portal-underlying tokens; gas is ETH.",
            "No alarms bind to these metrics yet.",
          ])
        }
      },
      # One Metrics Insights expression per widget: CloudWatch permits only one such query
      # per GetMetricData call, and a metric widget renders through exactly one call.
      {
        type   = "metric"
        x      = 0
        y      = 2
        width  = 8
        height = 6
        properties = {
          title   = "Deposit sweeps by outcome (per min)"
          region  = var.region
          period  = 60
          view    = "timeSeries"
          stacked = true
          metrics = [[{ expression = local.relayer_mi.sweeps_by_outcome, id = "sweeps" }]]
        }
      },
      {
        type   = "metric"
        x      = 8
        y      = 2
        width  = 8
        height = 6
        properties = {
          title   = "L1 operations by outcome (per min)"
          region  = var.region
          period  = 60
          view    = "timeSeries"
          stacked = true
          metrics = [[{ expression = local.relayer_mi.l1_ops_by_outcome, id = "l1ops" }]]
        }
      },
      {
        type   = "metric"
        x      = 16
        y      = 2
        width  = 8
        height = 6
        properties = {
          title   = "Withdrawals settled / failed (per min)"
          region  = var.region
          period  = 60
          view    = "timeSeries"
          stacked = true
          metrics = [[{ expression = local.relayer_mi.withdrawals_by_outcome, id = "wd" }]]
        }
      },
      {
        type   = "metric"
        x      = 0
        y      = 8
        width  = 8
        height = 6
        properties = {
          title   = "Sweep defers by reason (per min)"
          region  = var.region
          period  = 60
          view    = "timeSeries"
          metrics = [[{ expression = local.relayer_mi.sweep_defer_reasons, id = "sdefer" }]]
        }
      },
      {
        type   = "metric"
        x      = 8
        y      = 8
        width  = 8
        height = 6
        properties = {
          title   = "L1 operation defers by reason (per min)"
          region  = var.region
          period  = 60
          view    = "timeSeries"
          metrics = [[{ expression = local.relayer_mi.l1_op_defer_reasons, id = "odefer" }]]
        }
      },
      {
        type   = "metric"
        x      = 16
        y      = 8
        width  = 8
        height = 6
        properties = {
          title   = "Withdrawal jobs by status"
          region  = var.region
          period  = 60
          view    = "timeSeries"
          metrics = [[{ expression = local.relayer_mi.withdrawal_jobs, id = "jobs" }]]
          yAxis   = { left = { min = 0 } }
        }
      },
      {
        type   = "metric"
        x      = 0
        y      = 14
        width  = 8
        height = 6
        properties = {
          title   = "Pending sweep targets per version"
          region  = var.region
          period  = 60
          view    = "timeSeries"
          metrics = [[{ expression = local.relayer_mi.sweep_backlog, id = "sbacklog" }]]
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
          title   = "Pending L1 operations per version"
          region  = var.region
          period  = 60
          view    = "timeSeries"
          metrics = [[{ expression = local.relayer_mi.l1_op_backlog, id = "obacklog" }]]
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
          title   = "Watcher age by stream (s; flatline growth = stuck)"
          region  = var.region
          period  = 60
          view    = "timeSeries"
          metrics = [[{ expression = local.relayer_mi.watcher_age, id = "age" }]]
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
          title   = "Gas spent by subsystem (ETH per 5 min)"
          region  = var.region
          period  = 300
          view    = "timeSeries"
          stacked = true
          metrics = [[{ expression = local.relayer_mi.gas_spent, id = "gas" }]]
        }
      },
      {
        type   = "metric"
        x      = 8
        y      = 20
        width  = 8
        height = 6
        properties = {
          title   = "Tips received by subsystem (portal tokens per 5 min)"
          region  = var.region
          period  = 300
          view    = "timeSeries"
          stacked = true
          metrics = [[{ expression = local.relayer_mi.tips_received, id = "tips" }]]
        }
      },
      {
        type   = "metric"
        x      = 16
        y      = 20
        width  = 8
        height = 6
        properties = {
          title   = "Signer ETH balance per version (MIN)"
          region  = var.region
          period  = 60
          view    = "timeSeries"
          metrics = [[{ expression = local.relayer_mi.eth_balance, id = "bal" }]]
          yAxis   = { left = { min = 0 } }
        }
      },
      {
        type   = "metric"
        x      = 0
        y      = 26
        width  = 8
        height = 6
        properties = {
          title   = "Stuck-nonce checks by subsystem (per min)"
          region  = var.region
          period  = 60
          view    = "timeSeries"
          metrics = [[{ expression = local.relayer_mi.tx_stuck, id = "stuck" }]]
        }
      },
      {
        type   = "metric"
        x      = 8
        y      = 26
        width  = 8
        height = 6
        properties = {
          title  = "Collector heartbeat (flatline = metrics pipeline down)"
          region = var.region
          stat   = "Maximum"
          period = 60
          view   = "timeSeries"
          metrics = [
            ["Oxide/Collector", "otelcol_process_uptime", "deployment.environment.name", var.deployment_env_name],
          ]
        }
      },
      {
        type   = "log"
        x      = 16
        y      = 26
        width  = 8
        height = 6
        properties = {
          title  = "Relayer warnings and errors (latest)"
          region = var.region
          view   = "table"
          query  = "SOURCE '${aws_cloudwatch_log_group.relayer.name}' | fields @timestamp, @message | filter @message like /WARN|ERROR/ | sort @timestamp desc | limit 50"
        }
      },
    ]
  })
}
