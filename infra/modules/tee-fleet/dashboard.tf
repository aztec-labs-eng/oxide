# ---------- Tee-router dashboard ----------
#
# One env-stable dashboard over the router's OTel metrics (CloudWatch namespace `Oxide`, written by the
# env's collector) plus the collector heartbeat. Widgets query with Metrics Insights, so versions appear
# and disappear with the fleet — the dashboard needs no per-version deploy step.
#
# Reading notes:
#   - awsemf publishes EMF summaries (count/sum/min/max) for histograms, so latency shows averages and
#     maxima, not percentiles. Percentile/SLO views need a different export path and are deferred.
#   - The `request.active` SUM and the gauges are exported once per task per minute; those widgets pin
#     period 60 so a longer period does not double-count export intervals.
#   - The heartbeat widget separates "no traffic" from "dead pipeline": if it flatlines, every other
#     widget's silence is the collector, not the fleet.

locals {
  # The awsemf dimension sets (see infra/modules/otel-collector/config.yaml.tftpl). Metrics Insights
  # SCHEMA() must list a metric's dimension set exactly.
  dims_base     = "\"deployment.environment.name\", \"service.name\", \"service.version\""
  dims_request  = "${local.dims_base}, \"http.response.status_code\", \"http.route\", \"oxide.tee_router.outcome\""
  dims_disc     = "${local.dims_base}, \"oxide.tee_router.discovery_failure.kind\""
  dims_upstream = "${local.dims_base}, \"oxide.tee_router.upstream_failure.kind\""

  router_where = "WHERE \"service.name\" = 'oxide-tee-router' AND \"deployment.environment.name\" = '${var.deployment_env_name}'"

  mi = {
    traffic_by_outcome = "SELECT SUM(\"oxide.tee_router.request.count\") FROM SCHEMA(\"Oxide\", ${local.dims_request}) ${local.router_where} GROUP BY \"oxide.tee_router.outcome\""
    duration_avg       = "SELECT AVG(\"oxide.tee_router.request.duration\") FROM SCHEMA(\"Oxide\", ${local.dims_base}) ${local.router_where} GROUP BY \"service.version\""
    duration_max       = "SELECT MAX(\"oxide.tee_router.request.duration\") FROM SCHEMA(\"Oxide\", ${local.dims_base}) ${local.router_where} GROUP BY \"service.version\""
    routable_max       = "SELECT MAX(\"oxide.tee_router.target.routable\") FROM SCHEMA(\"Oxide\", ${local.dims_base}) ${local.router_where} GROUP BY \"service.version\""
    active_sum         = "SELECT SUM(\"oxide.tee_router.request.active\") FROM SCHEMA(\"Oxide\", ${local.dims_base}) ${local.router_where} GROUP BY \"service.version\""
    discovery_age_max  = "SELECT MAX(\"oxide.tee_router.discovery.age\") FROM SCHEMA(\"Oxide\", ${local.dims_base}) ${local.router_where} GROUP BY \"service.version\""
    discovery_failures = "SELECT SUM(\"oxide.tee_router.discovery.failure\") FROM SCHEMA(\"Oxide\", ${local.dims_disc}) ${local.router_where} GROUP BY \"oxide.tee_router.discovery_failure.kind\""
    upstream_failures  = "SELECT SUM(\"oxide.tee_router.upstream.failure\") FROM SCHEMA(\"Oxide\", ${local.dims_upstream}) ${local.router_where} GROUP BY \"oxide.tee_router.upstream_failure.kind\""
  }
}

resource "aws_cloudwatch_dashboard" "tee_router" {
  dashboard_name = "oxide-tee-router-${var.deployment_env_name}"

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
            "## Tee-router (${var.deployment_env_name})",
            "All versions, via Metrics Insights over the `Oxide` namespace.",
            "Latency is EMF avg/max (no percentiles).",
            "Alarms: `tee-routable` (also missing telemetry), `discovery-stale`, `alb-5xx`, `below-floor` — see enclave/fleet/README.md.",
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
          title   = "Traffic by outcome (req/min)"
          region  = var.region
          stat    = "Sum"
          period  = 60
          view    = "timeSeries"
          stacked = true
          metrics = [[{ expression = local.mi.traffic_by_outcome, id = "traffic" }]]
        }
      },
      # One Metrics Insights expression per widget: CloudWatch permits only one such query
      # per GetMetricData call, and a metric widget renders through exactly one call.
      {
        type   = "metric"
        x      = 12
        y      = 2
        width  = 6
        height = 6
        properties = {
          title   = "Request duration per version (s, avg)"
          region  = var.region
          period  = 60
          view    = "timeSeries"
          metrics = [[{ expression = local.mi.duration_avg, id = "davg" }]]
        }
      },
      {
        type   = "metric"
        x      = 18
        y      = 2
        width  = 6
        height = 6
        properties = {
          title   = "Request duration per version (s, worst)"
          region  = var.region
          period  = 60
          view    = "timeSeries"
          metrics = [[{ expression = local.mi.duration_max, id = "dmax" }]]
        }
      },
      {
        type   = "metric"
        x      = 0
        y      = 8
        width  = 12
        height = 6
        properties = {
          title   = "Routable targets per version (MAX across tasks)"
          region  = var.region
          period  = 60
          view    = "timeSeries"
          metrics = [[{ expression = local.mi.routable_max, id = "routable" }]]
          yAxis   = { left = { min = 0 } }
        }
      },
      {
        type   = "metric"
        x      = 12
        y      = 8
        width  = 12
        height = 6
        properties = {
          title   = "Active requests per version (SUM across tasks)"
          region  = var.region
          period  = 60
          view    = "timeSeries"
          metrics = [[{ expression = local.mi.active_sum, id = "active" }]]
          yAxis   = { left = { min = 0 } }
        }
      },
      {
        type   = "metric"
        x      = 0
        y      = 14
        width  = 12
        height = 6
        properties = {
          title   = "Discovery age per version (s, worst task)"
          region  = var.region
          period  = 60
          view    = "timeSeries"
          metrics = [[{ expression = local.mi.discovery_age_max, id = "age" }]]
          yAxis   = { left = { min = 0 } }
        }
      },
      {
        type   = "metric"
        x      = 12
        y      = 14
        width  = 6
        height = 6
        properties = {
          title   = "Discovery failures by kind (per min)"
          region  = var.region
          period  = 60
          view    = "timeSeries"
          metrics = [[{ expression = local.mi.discovery_failures, id = "dfail" }]]
        }
      },
      {
        type   = "metric"
        x      = 18
        y      = 14
        width  = 6
        height = 6
        properties = {
          title   = "Upstream failures by kind (per min)"
          region  = var.region
          period  = 60
          view    = "timeSeries"
          metrics = [[{ expression = local.mi.upstream_failures, id = "ufail" }]]
        }
      },
      {
        type   = "metric"
        x      = 0
        y      = 20
        width  = 12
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
    ]
  })
}
