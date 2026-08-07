terraform {
  required_version = ">= 1.5.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.40, < 7.0"
    }
  }
}

# SSM Parameter Store wrapper for non-secret config (chain IDs, RPC URLs,
# CloudFront distribution IDs, deployment-env manifest bucket name — anything the cd-dev
# workflow looks up at deploy time but that's safe to log).
#
# This module deliberately rejects `SecureString`. Secret material lives in
# Secrets Manager (terraform/modules/secrets/), which is purpose-built for
# rotation, replication, and resource policies. Mixing the two leads to
# half-rotated secrets sitting in SSM forever.

locals {
  # Build the full /oxide/<deployment-env>/<key> name from the deployment env prefix + each map key.
  # Centralized so consumers can't accidentally write a parameter outside the
  # convention.
  full_names = {
    for key, spec in var.parameters :
    key => "/oxide/${var.deployment_env_name}/${key}"
  }
}

resource "aws_ssm_parameter" "this" {
  # checkov:skip=CKV2_AWS_34: Module is for non-secret config only; the SecureString precondition below rejects secret material at plan time, and secrets live in terraform/modules/secrets/ (Secrets Manager).
  for_each = var.parameters

  name        = local.full_names[each.key]
  description = each.value.description
  type        = each.value.type
  value       = each.value.value
  tier        = each.value.tier

  data_type = each.value.type == "StringList" ? "text" : (each.value.data_type == null ? "text" : each.value.data_type)

  tags = merge(var.tags, each.value.tags)

  lifecycle {
    precondition {
      condition     = each.value.type != "SecureString"
      error_message = "ssm-params rejects SecureString. Use terraform/modules/secrets/ for secret material."
    }
    precondition {
      condition     = length(each.value.description) > 0
      error_message = "Parameter ${each.key} must have a non-empty description."
    }
  }
}
