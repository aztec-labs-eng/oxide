locals { prefix = "/oxide/${var.deployment_env_name}/shared" }

data "aws_vpc" "default" { default = true }
data "aws_ssm_parameter" "fleet_private_subnets" { name = "${local.prefix}/fleet/private-subnet-ids" }
data "aws_ssm_parameter" "fleet_router_sg" { name = "${local.prefix}/fleet/router-security-group-id" }
data "aws_ssm_parameter" "fleet_alarm_topic" { name = "${local.prefix}/fleet/alarms-topic-arn" }
data "aws_ssm_parameter" "service_host_sg" { name = "${local.prefix}/svc-host/security-group-id" }
data "aws_ssm_parameter" "relayer_host_sg" { name = "${local.prefix}/relayer-host/security-group-id" }
data "aws_ssm_parameter" "resolver_vpc" { name = "${local.prefix}/resolver/vpc-id" }

data "aws_vpc" "resolver" { id = data.aws_ssm_parameter.resolver_vpc.value }

module "otel_collector" {
  source     = "../../../modules/otel-collector"
  env_name   = var.deployment_env_name
  account_id = var.account_id
  region     = var.region
  vpc_id     = data.aws_vpc.default.id
  subnet_ids = split(",", data.aws_ssm_parameter.fleet_private_subnets.value)
  producer_security_group_ids = {
    tee-router   = data.aws_ssm_parameter.fleet_router_sg.value
    svc-host     = data.aws_ssm_parameter.service_host_sg.value
    relayer-host = data.aws_ssm_parameter.relayer_host_sg.value
  }
  peer_vpcs = {
    resolver = {
      vpc_id     = data.aws_vpc.resolver.id
      cidr_block = data.aws_vpc.resolver.cidr_block
    }
  }
  alarm_sns_topic_arn = data.aws_ssm_parameter.fleet_alarm_topic.value
}

module "shared_config" {
  source              = "../../../modules/ssm-params"
  deployment_env_name = var.deployment_env_name
  parameters = {
    "shared/otel/collector-endpoint" = {
      description = "Private OTel collector OTLP endpoint."
      value       = module.otel_collector.metrics_endpoint_url
    }
  }
}
