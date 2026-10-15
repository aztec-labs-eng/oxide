# The env's log forwarder. Units subscribe their own log groups to the function in
# <ssmRoot>/<env>/shared/otel/log-forwarder-arn. Apply infra/root first.

variable "environment" {
  description = "Deployment env. Selects environments/profiles/<env>.json."
  type        = string
}

locals {
  profile = jsondecode(file("${path.module}/../../environments/profiles/${var.environment}.json"))
  shared  = "${local.profile.ssmRoot}/${var.environment}/shared"
  # Follows the switch that turns on the collector's logs pipeline in infra/root.
  enabled = try(local.profile.globalOtelEndpoint, null) != null
  network = nonsensitive(jsondecode(data.aws_ssm_parameter.network.value))
}

data "aws_ssm_parameter" "network" {
  name = "${local.shared}/network"
}

data "aws_ssm_parameter" "collector_logs_endpoint" {
  name = "${local.shared}/otel/collector-logs-endpoint"
}

data "aws_ssm_parameter" "collector_security_group_id" {
  name = "${local.shared}/otel/collector-security-group-id"
}

data "aws_ssm_parameter" "l1_observer_function_name" {
  name = "${local.shared}/l1-observer/function-name"
}

module "log_forwarder" {
  source = "../modules/log-forwarder"
  count  = local.enabled ? 1 : 0

  env_name   = var.environment
  account_id = local.profile.accountId
  region     = local.profile.region

  vpc_id                      = local.network.vpc_id
  subnet_ids                  = local.network.service_subnet_ids
  collector_security_group_id = data.aws_ssm_parameter.collector_security_group_id.insecure_value
  collector_logs_url          = data.aws_ssm_parameter.collector_logs_endpoint.insecure_value
}

# infra/root creates this log group.
resource "aws_cloudwatch_log_subscription_filter" "l1_observer" {
  count           = local.enabled ? 1 : 0
  name            = "oxide-log-forwarder"
  log_group_name  = "/aws/lambda/${data.aws_ssm_parameter.l1_observer_function_name.insecure_value}"
  filter_pattern  = ""
  destination_arn = module.log_forwarder[0].function_arn
}

resource "aws_ssm_parameter" "log_forwarder_arn" {
  count       = local.enabled ? 1 : 0
  name        = "${local.shared}/otel/log-forwarder-arn"
  description = "Log forwarder function. Units subscribe their log groups to it."
  type        = "String"
  value       = module.log_forwarder[0].function_arn
}
