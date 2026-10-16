data "aws_caller_identity" "current" {}

locals {
  ssm_prefix = "${jsondecode(file("${path.module}/../../../environments/profiles/${var.environment}.json")).ssmRoot}/${var.environment}"
}

data "aws_ssm_parameter" "network" {
  name = "${local.ssm_prefix}/shared/network"
}

locals {
  network = nonsensitive(jsondecode(data.aws_ssm_parameter.network.value))
}

resource "terraform_data" "network_guard" {
  input = local.network.vpc_id
  lifecycle {
    precondition {
      condition     = local.network.environment == var.environment && local.network.account_id == data.aws_caller_identity.current.account_id && local.network.account_id == var.expected_account_id && local.network.region == var.aws_region
      error_message = "Shared network account or Region differs from the TEE target."
    }
  }
}

data "aws_prefix_list" "s3" {
  name = "com.amazonaws.${var.aws_region}.s3"
}

data "aws_prefix_list" "dynamodb" {
  name = "com.amazonaws.${var.aws_region}.dynamodb"
}

# The env's OTel collector, published by the root.
data "aws_ssm_parameter" "otel_collector_endpoint" {
  name = "${local.ssm_prefix}/shared/otel/collector-endpoint"
}

data "aws_ssm_parameter" "otel_collector_security_group_id" {
  name = "${local.ssm_prefix}/shared/otel/collector-security-group-id"
}

# The env's log forwarder from infra/log-forwarder, or null when the env has none.
data "aws_ssm_parameters_by_path" "otel" {
  path = "${local.ssm_prefix}/shared/otel"
}

locals {
  log_forwarder_arn = lookup(zipmap(data.aws_ssm_parameters_by_path.otel.names, nonsensitive(data.aws_ssm_parameters_by_path.otel.values)), "${local.ssm_prefix}/shared/otel/log-forwarder-arn", null)
}
