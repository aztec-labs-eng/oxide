locals {
  prefix = "/oxide/${var.env_name}/shared"

  # The relayer is a deployable of its own and still a valid producer for this collector: it stays in
  # the account's default VPC, which is where the collector runs. Only the handle's name moved.
  relayer_prefix = "/oxide/${var.env_name}/relayer"
}

data "aws_vpc" "default" { default = true }
data "aws_ssm_parameter" "fleet_private_subnets" { name = "${local.prefix}/fleet/private-subnet-ids" }
data "aws_ssm_parameter" "fleet_router_sg" { name = "${local.prefix}/fleet/router-security-group-id" }
data "aws_ssm_parameter" "fleet_alarm_topic" { name = "${local.prefix}/fleet/alarms-topic-arn" }
data "aws_ssm_parameter" "relayer_host_sg" { name = "${local.relayer_prefix}/host/security-group-id" }

module "otel_collector" {
  source     = "../../../../modules/otel-collector"
  env_name   = var.env_name
  account_id = local.account_id
  region     = local.region
  vpc_id     = data.aws_vpc.default.id
  subnet_ids = split(",", data.aws_ssm_parameter.fleet_private_subnets.value)
  # The resolver took its service host into its own VPC and dropped the peering, so nothing there
  # can reach this collector; the resolver gets its own sink. The relayer never left the default
  # VPC, so it is still a producer here.
  producer_security_group_ids = {
    tee-router   = data.aws_ssm_parameter.fleet_router_sg.value
    relayer-host = data.aws_ssm_parameter.relayer_host_sg.value
  }
  alarm_sns_topic_arn = data.aws_ssm_parameter.fleet_alarm_topic.value
}

module "shared_config" {
  source   = "../../../../modules/ssm-params"
  env_name = var.env_name
  parameters = {
    "shared/otel/collector-endpoint" = {
      description = "Private OTel collector OTLP endpoint."
      value       = module.otel_collector.metrics_endpoint_url
    }
  }
}
