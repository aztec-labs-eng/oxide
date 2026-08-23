# Every shared handle is read from SSM rather than from the bootstrap's state. That keeps the
# cross-boundary contract the deploy already uses — a version reads what the account bootstrap
# published — so this root needs no read access to another root's state and cannot be broken by a
# bootstrap refactor that preserves the published names.
#
# `insecure_value` (not `value`) because every one of these is a plain String handle. It keeps them
# out of Terraform's sensitive set, so plan output stays readable.

# Account and region come from infra/oxide/envs.json — one file for every root, script and workflow that
# needs to know where an env lives. `_comment` is skipped so the file can document itself.
locals {
  env_config = jsondecode(file("${path.module}/../envs.json"))[var.env_name]
  account_id = local.env_config.account_id
  region     = local.env_config.region
}

locals {
  ssm_prefix = "/oxide/${var.env_name}"

  # Comma-joined in SSM; split once here.
  subnet_ids         = split(",", data.aws_ssm_parameter.subnet_ids.insecure_value)
  private_subnet_ids = split(",", data.aws_ssm_parameter.private_subnet_ids.insecure_value)
}

# Both are choices the env made, so they arrive as published handles — always present, empty where the env has
# no DNS root, which is what lets these read unconditionally.
data "aws_ssm_parameter" "fleet_domain_name" {
  name = "${local.ssm_prefix}/shared/fleet/domain-name"
}

data "aws_ssm_parameter" "fleet_certificate_arn" {
  name = "${local.ssm_prefix}/shared/fleet/certificate-arn"
}

# The zone is not a choice: it is whichever zone serves the apex, so it is looked up rather than named. Gated,
# because a lookup that finds nothing fails the plan — including this version's own destroy.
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
  name = "${local.ssm_prefix}/shared/fleet/alarms-topic-arn"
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

# The ALB and its target group must land in whatever VPC the fleet's public subnets belong to; only
# the subnet ids are published.
data "aws_subnet" "fleet" {
  id = local.subnet_ids[0]
}
