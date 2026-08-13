# Substrate handles come from SSM, not from the bootstrap's state: the published names are the
# contract, so this root survives any bootstrap refactor that keeps them. `insecure_value` because
# every one of these is a plain String handle, which keeps plan output readable.

# Account and region come from infra/envs.json — one file for every root, script and workflow that
# needs to know where a deployment env lives. `_comment` is skipped so the file can document itself.
locals {
  env_config = jsondecode(file("${path.module}/../envs.json"))[var.deployment_env_name]
  account_id = local.env_config.account_id
  region     = local.env_config.region
}

locals {
  ssm_prefix     = "/oxide/${var.deployment_env_name}"
  secrets_prefix = "oxide/${var.deployment_env_name}"

  # Secret NAMES the gateway resolves at cold start. Values never enter function config or state.
  gateway_secret_ids = {
    private_key = "${local.secrets_prefix}/resolver-circuit-key"
    db_url      = "${local.secrets_prefix}/resolver-db-url"
    redis_url   = "${local.secrets_prefix}/resolver-redis-url"
  }

  gateway_subnet_ids = split(",", data.aws_ssm_parameter.gateway_subnet_ids.insecure_value)
}

data "aws_ssm_parameter" "kms_key_arn" {
  name = "${local.ssm_prefix}/shared/kms-key-arn"
}

data "aws_ssm_parameter" "gateway_function_name" {
  name = "${local.ssm_prefix}/shared/resolver-gateway/function-name"
}

data "aws_ssm_parameter" "gateway_execution_role_arn" {
  name = "${local.ssm_prefix}/shared/resolver-gateway/execution-role-arn"
}

data "aws_ssm_parameter" "gateway_security_group_id" {
  name = "${local.ssm_prefix}/shared/resolver-gateway/security-group-id"
}

data "aws_ssm_parameter" "gateway_subnet_ids" {
  name = "${local.ssm_prefix}/shared/resolver-gateway/subnet-ids"
}

data "aws_ssm_parameter" "gateway_api_execution_arn" {
  name = "${local.ssm_prefix}/shared/resolver-gateway/api-execution-arn"
}

# The spend cap. The bootstrap's tfvar is the single source of truth; it reaches the function here.
data "aws_ssm_parameter" "gateway_reserved_concurrency" {
  name = "${local.ssm_prefix}/shared/resolver-gateway/reserved-concurrency"
}

data "aws_ssm_parameter" "svc_host_launch_template_id" {
  count = var.enable_service_host ? 1 : 0
  name  = "${local.ssm_prefix}/shared/svc-host/launch-template-id"
}

data "aws_ssm_parameter" "svc_host_eip_allocation_id" {
  count = var.enable_service_host ? 1 : 0
  name  = "${local.ssm_prefix}/shared/svc-host/eip-allocation-id"
}
