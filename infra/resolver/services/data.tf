
locals {
  env_config = yamldecode(file("${path.module}/../../environments.yaml")).environments[var.env_name].aws
  account_id = local.env_config.account_id
  region     = local.env_config.region
}

locals {
  ssm_prefix     = "/oxide/${var.env_name}/resolver"
  secrets_prefix = "oxide/${var.env_name}/resolver"

  gateway_secret_ids = {
    private_key = "${local.secrets_prefix}/circuit-key"
    db_url      = "${local.secrets_prefix}/db-url"
    redis_url   = "${local.secrets_prefix}/redis-url"
  }

  gateway_subnet_ids = split(",", data.aws_ssm_parameter.gateway_subnet_ids.insecure_value)
}

data "aws_ssm_parameter" "kms_key_arn" {
  name = "${local.ssm_prefix}/kms-key-arn"
}

data "aws_ssm_parameter" "gateway_function_name" {
  name = "${local.ssm_prefix}/gateway/function-name"
}

data "aws_ssm_parameter" "gateway_execution_role_arn" {
  name = "${local.ssm_prefix}/gateway/execution-role-arn"
}

data "aws_ssm_parameter" "gateway_security_group_id" {
  name = "${local.ssm_prefix}/gateway/security-group-id"
}

data "aws_ssm_parameter" "gateway_subnet_ids" {
  name = "${local.ssm_prefix}/gateway/subnet-ids"
}

data "aws_ssm_parameter" "gateway_api_execution_arn" {
  name = "${local.ssm_prefix}/gateway/api-execution-arn"
}

# Published by the world bootstrap; reachable from the gateway subnets over the resolver-VPC peering
# it also creates.
data "aws_ssm_parameter" "otel_collector_endpoint" {
  name = "/oxide/${var.env_name}/shared/otel/collector-endpoint"
}

data "aws_ssm_parameter" "gateway_reserved_concurrency" {
  name = "${local.ssm_prefix}/gateway/reserved-concurrency"
}

data "aws_ssm_parameter" "svc_host_launch_template_id" {
  name = "${local.ssm_prefix}/svc-host/launch-template-id"
}

data "aws_ssm_parameter" "svc_host_eip_allocation_id" {
  name = "${local.ssm_prefix}/svc-host/eip-allocation-id"
}
