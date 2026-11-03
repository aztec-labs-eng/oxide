data "terraform_remote_state" "foundation" {
  backend = "s3"
  config = {
    bucket = var.foundation_state_bucket
    key    = "resolver/${var.environment}/${var.operator_id}/foundation/terraform.tfstate"
    region = var.aws_region
  }
}

resource "terraform_data" "namespace" {
  input            = { environment = var.environment, operator_id = var.operator_id }
  triggers_replace = [var.environment, var.operator_id]
  lifecycle { prevent_destroy = true }
}

resource "terraform_data" "input_guardrails" {
  input = local.foundation.vpc_id
  lifecycle {
    precondition {
      condition     = local.foundation.environment == var.environment && local.foundation.aws_region == var.aws_region && local.foundation.operator_id == var.operator_id
      error_message = "Runtime environment, region, and operator_id must match the selected foundation state."
    }
    precondition {
      condition     = var.gateway_timeout_seconds * 1000 < var.api_integration_timeout_ms
      error_message = "The gateway timeout must be shorter than the HTTP API integration timeout."
    }
    precondition {
      condition     = var.gateway_provisioned_concurrency <= var.gateway_reserved_concurrency
      error_message = "The gateway provisioned concurrency must not exceed the gateway reserved concurrency."
    }
    precondition {
      condition = alltrue([
        for address in concat([var.name_registry_address, var.resolver_address, var.sipa_factory_address, var.operation_executor_address], keys(var.deposit_subsidies), values(var.deposit_subsidies)) :
        can(regex("^0x[0-9a-fA-F]{40}$", address))
      ]) && can(regex("^0x[0-9a-fA-F]{64}$", var.broadcaster_address))
      error_message = "L1 addresses must be 20-byte hex and the Broadcaster address must be 32-byte hex."
    }
  }
}
