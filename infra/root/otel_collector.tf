# The env's private OpenTelemetry collector: services export OTLP/HTTP metrics to the endpoint in
# <ssmRoot>/<env>/shared/otel/collector-endpoint, and the collector forwards them to CloudWatch under the
# Oxide namespace and, when the profile sets globalOtelEndpoint, to the global Aztec collector behind
# Grafana. Producers are allow-listed by the service and host subnet CIDRs, because this root applies
# before the units that own their security groups. See modules/otel-collector.
module "otel_collector" {
  source     = "../modules/otel-collector"
  env_name   = var.environment
  account_id = local.expected_account_id
  region     = local.aws_region
  ssm_prefix = local.ssm_prefix

  vpc_id     = aws_vpc.shared.id
  subnet_ids = local.network.service_subnet_ids

  producer_security_group_ids = {}
  peer_vpcs                   = {}
  client_cidrs                = { for key, subnet in local.endpoint_sources : "${var.environment} ${key}" => subnet.cidr }

  alarm_sns_topic_arn       = aws_sns_topic.alerts.arn
  heartbeat_missing_minutes = 15

  # Null keeps the env CloudWatch-only. Set only after <ssmRoot>/<env>/secrets/global-otel-api-key exists.
  global_otel_endpoint = try(local.env.globalOtelEndpoint, null)
}

# A copy of every CloudWatch log in the account goes through the collector to the global Aztec collector. It
# needs the global logs pipeline, so it follows the same globalOtelEndpoint switch. See modules/log-forwarder.
module "log_forwarder" {
  source = "../modules/log-forwarder"
  count  = try(local.env.globalOtelEndpoint, null) == null ? 0 : 1

  env_name   = var.environment
  account_id = local.expected_account_id
  region     = local.aws_region

  vpc_id                      = aws_vpc.shared.id
  subnet_ids                  = local.network.service_subnet_ids
  collector_security_group_id = module.otel_collector.security_group_id
  collector_logs_url          = module.otel_collector.logs_endpoint_url
  excluded_log_group_names    = module.otel_collector.log_group_names
}

resource "aws_ssm_parameter" "otel_collector_endpoint" {
  name        = "${local.ssm_prefix}/shared/otel/collector-endpoint"
  description = "Full OTLP/HTTP metrics URL of the env's private OTel collector. Set OTEL_EXPORTER_OTLP_METRICS_ENDPOINT to this verbatim. Resolvable only inside the env's VPC."
  type        = "String"
  value       = module.otel_collector.metrics_endpoint_url
}

resource "aws_ssm_parameter" "otel_collector_security_group_id" {
  name        = "${local.ssm_prefix}/shared/otel/collector-security-group-id"
  description = "Security group of the env's OTel collector. Producers allow egress to it on the OTLP/HTTP port."
  type        = "String"
  value       = module.otel_collector.security_group_id
}
