
locals {
  environment = yamldecode(file("${path.module}/../../environments.yaml")).environments[var.env_name]
  env_config  = local.environment.aws
  account_id  = local.env_config.account_id
  region      = local.env_config.region
}

locals {
  ssm_prefix = "/oxide/${var.env_name}"

  subnet_ids         = split(",", data.aws_ssm_parameter.subnet_ids.insecure_value)
  private_subnet_ids = split(",", data.aws_ssm_parameter.private_subnet_ids.insecure_value)
}

data "aws_ssm_parameter" "fleet_domain_name" {
  name = "${local.ssm_prefix}/shared/fleet/domain-name"
}

data "aws_ssm_parameter" "fleet_certificate_arn" {
  name = "${local.ssm_prefix}/shared/fleet/certificate-arn"
}

data "aws_route53_zone" "fleet" {
  count        = local.fleet_https ? 1 : 0
  name         = local.fleet_domain_name
  private_zone = false
}

data "aws_ssm_parameter" "eif_bucket" {
  name = "${local.ssm_prefix}/shared/fleet/eif-bucket"
}

data "aws_ssm_parameter" "ecs_cluster" {
  name = "${local.ssm_prefix}/shared/fleet/ecs-cluster"
}

data "aws_ssm_parameter" "cloudmap_namespace_id" {
  name = "${local.ssm_prefix}/shared/fleet/cloudmap-namespace-id"
}

data "aws_ssm_parameter" "cloudmap_namespace_name" {
  name = "${local.ssm_prefix}/shared/fleet/cloudmap-namespace-name"
}

data "aws_ssm_parameter" "alb_security_group_id" {
  name = "${local.ssm_prefix}/shared/fleet/alb-security-group-id"
}

data "aws_ssm_parameter" "web_acl_arn" {
  name = "${local.ssm_prefix}/shared/fleet/web-acl-arn"
}

data "aws_ssm_parameter" "router_security_group_id" {
  name = "${local.ssm_prefix}/shared/fleet/router-security-group-id"
}

data "aws_ssm_parameter" "router_task_role_arn" {
  name = "${local.ssm_prefix}/shared/fleet/router-task-role-arn"
}

data "aws_ssm_parameter" "router_execution_role_arn" {
  name = "${local.ssm_prefix}/shared/fleet/router-execution-role-arn"
}

data "aws_ssm_parameter" "registrar_role_arn" {
  name = "${local.ssm_prefix}/shared/fleet/registrar-role-arn"
}

data "aws_ssm_parameter" "registrar_security_group_id" {
  name = "${local.ssm_prefix}/shared/fleet/registrar-security-group-id"
}

data "aws_ssm_parameter" "host_security_group_id" {
  name = "${local.ssm_prefix}/shared/fleet/host-security-group-id"
}

data "aws_ssm_parameter" "subnet_ids" {
  name = "${local.ssm_prefix}/shared/fleet/subnet-ids"
}

data "aws_ssm_parameter" "private_subnet_ids" {
  name = "${local.ssm_prefix}/shared/fleet/private-subnet-ids"
}

data "aws_ssm_parameter" "alarms_topic_arn" {
  name = "${local.ssm_prefix}/shared/alarms-topic-arn"
}

data "aws_ssm_parameter" "otel_collector_endpoint" {
  name = "${local.ssm_prefix}/shared/otel/collector-endpoint"
}

data "aws_ssm_parameter" "tee_host_ami" {
  name = "${local.ssm_prefix}/shared/tee-host/ami"
}

data "aws_ssm_parameter" "tee_host_instance_profile_arn" {
  name = "${local.ssm_prefix}/shared/tee-host/instance-profile-arn"
}

data "aws_subnet" "fleet" {
  id = local.subnet_ids[0]
}
