locals {
  prefix = "/oxide/${var.env_name}/shared"

  relayer_prefix  = "/oxide/${var.env_name}/relayer"
  resolver_prefix = "/oxide/${var.env_name}/resolver"
}

# The collector lives with the fleet in the default VPC. Resolver producers (gateway, watcher) live in
# the resolver app VPC and reach it over the peering this stack creates.
data "aws_vpc" "default" { default = true }

data "aws_ssm_parameter" "fleet_private_subnets" { name = "${local.prefix}/fleet/private-subnet-ids" }
data "aws_ssm_parameter" "fleet_private_route_table" { name = "${local.prefix}/fleet/private-route-table-id" }
data "aws_ssm_parameter" "fleet_router_sg" { name = "${local.prefix}/fleet/router-security-group-id" }
data "aws_ssm_parameter" "fleet_registrar_sg" { name = "${local.prefix}/fleet/registrar-security-group-id" }
data "aws_ssm_parameter" "relayer_host_sg" { name = "${local.relayer_prefix}/host/security-group-id" }

data "aws_ssm_parameter" "resolver_vpc_id" { name = "${local.resolver_prefix}/vpc-id" }
data "aws_ssm_parameter" "resolver_vpc_cidr" { name = "${local.resolver_prefix}/vpc-cidr" }
data "aws_ssm_parameter" "resolver_private_route_table" { name = "${local.resolver_prefix}/private-route-table-id" }
data "aws_ssm_parameter" "resolver_public_route_table" { name = "${local.resolver_prefix}/public-route-table-id" }

# ---------- Resolver-VPC peering ----------

resource "aws_vpc_peering_connection" "resolver" {
  vpc_id      = data.aws_vpc.default.id
  peer_vpc_id = data.aws_ssm_parameter.resolver_vpc_id.value
  auto_accept = true
  tags        = { Name = "oxide-world-resolver-${var.env_name}" }
}

resource "aws_route" "fleet_to_resolver" {
  route_table_id            = data.aws_ssm_parameter.fleet_private_route_table.value
  destination_cidr_block    = data.aws_ssm_parameter.resolver_vpc_cidr.value
  vpc_peering_connection_id = aws_vpc_peering_connection.resolver.id
}

# Both resolver tiers produce metrics: the gateway Lambda runs in the private subnets, the watcher
# host in the first public subnet.
resource "aws_route" "resolver_private_to_fleet" {
  route_table_id            = data.aws_ssm_parameter.resolver_private_route_table.value
  destination_cidr_block    = data.aws_vpc.default.cidr_block
  vpc_peering_connection_id = aws_vpc_peering_connection.resolver.id
}

resource "aws_route" "resolver_public_to_fleet" {
  route_table_id            = data.aws_ssm_parameter.resolver_public_route_table.value
  destination_cidr_block    = data.aws_vpc.default.cidr_block
  vpc_peering_connection_id = aws_vpc_peering_connection.resolver.id
}

# ---------- Alarms topic ----------

resource "aws_sns_topic" "alarms" {
  name = "oxide-alarms-${var.env_name}"
}

# ---------- Collector ----------

module "otel_collector" {
  source     = "../../../../modules/otel-collector"
  env_name   = var.env_name
  account_id = local.account_id
  region     = local.region
  vpc_id     = data.aws_vpc.default.id
  subnet_ids = split(",", data.aws_ssm_parameter.fleet_private_subnets.value)
  producer_security_group_ids = {
    tee-router    = data.aws_ssm_parameter.fleet_router_sg.value
    tee-registrar = data.aws_ssm_parameter.fleet_registrar_sg.value
    relayer-host  = data.aws_ssm_parameter.relayer_host_sg.value
  }
  peer_vpcs = {
    resolver = {
      vpc_id     = data.aws_ssm_parameter.resolver_vpc_id.value
      cidr_block = data.aws_ssm_parameter.resolver_vpc_cidr.value
    }
  }
  alarm_sns_topic_arn = aws_sns_topic.alarms.arn
}

# The metric only exists through the collector's EMF extraction (modules/otel-collector declares its
# version-free dimension set); the per-version fee-juice alarm lives with the version. The balance
# only moves when a registrar spends, so datapoints are sparse: ignore missing data and alarm on the
# latest reading.
resource "aws_cloudwatch_metric_alarm" "registrar_eth_low" {
  alarm_name        = "oxide-tee-registrar-eth-low-${var.env_name}"
  alarm_description = "Registrar key ETH below the funding threshold; registrations will start failing out-of-gas."
  namespace         = "Oxide"
  metric_name       = "oxide.tee_registrar.eth_balance"
  dimensions = {
    "service.name"                = "oxide-tee-registrar"
    "deployment.environment.name" = var.env_name
  }
  statistic           = "Minimum"
  period              = 300
  evaluation_periods  = 1
  comparison_operator = "LessThanThreshold"
  threshold           = var.registrar_eth_low_threshold
  treat_missing_data  = "ignore"
  alarm_actions       = [aws_sns_topic.alarms.arn]
  ok_actions          = [aws_sns_topic.alarms.arn]
}

module "shared_config" {
  source   = "../../../../modules/ssm-params"
  env_name = var.env_name
  parameters = {
    "shared/otel/collector-endpoint" = {
      description = "Private OTel collector OTLP endpoint."
      value       = module.otel_collector.metrics_endpoint_url
    }
    "shared/alarms-topic-arn" = {
      description = "Env alarms topic every deployable's alarms publish to."
      value       = aws_sns_topic.alarms.arn
    }
  }
}
