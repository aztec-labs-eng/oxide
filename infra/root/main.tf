data "aws_caller_identity" "current" {}

# AWS environment facts are shared with the deployment scripts.
locals {
  env                  = jsondecode(file("${path.module}/../../environments/profiles/${var.environment}.json"))
  aws_region           = local.env.region
  expected_account_id  = local.env.accountId
  root_resource_prefix = try(local.env.rootResourcePrefix, "oxide")
  manifest_hostname    = local.env.domain
  ssm_prefix           = "${local.env.ssmRoot}/${var.environment}"
}

data "aws_route53_zone" "parent" {
  zone_id = local.env.hostedZoneId
}

resource "terraform_data" "target_guard" {
  input = {
    account_id = data.aws_caller_identity.current.account_id
    zone_name  = data.aws_route53_zone.parent.name
  }

  lifecycle {
    precondition {
      condition     = data.aws_caller_identity.current.account_id == local.expected_account_id
      error_message = "AWS credentials point at the wrong account for this environment."
    }
    precondition {
      condition     = endswith(local.manifest_hostname, ".${trimsuffix(data.aws_route53_zone.parent.name, ".")}")
      error_message = "The environment's domain is not inside its hosted zone."
    }
    precondition {
      condition     = can(regex("^/[A-Za-z0-9_-]+(/[A-Za-z0-9_-]+)*$", local.env.ssmRoot))
      error_message = "The environment's SSM root must be an absolute path without a trailing slash."
    }
    precondition {
      condition     = can(regex("^[a-z][a-z0-9-]*$", local.root_resource_prefix))
      error_message = "rootResourcePrefix must start with a lowercase letter and contain only lowercase letters, digits and hyphens."
    }
  }
}

locals {
  state_bucket_names = {
    resolver        = "${local.root_resource_prefix}-resolver-tfstate-${var.environment}-${local.expected_account_id}"
    relayer         = "${local.root_resource_prefix}-relayer-tfstate-${var.environment}-${local.expected_account_id}"
    tee             = "${local.root_resource_prefix}-tee-tfstate-${var.environment}-${local.expected_account_id}"
    observer        = "${local.root_resource_prefix}-observer-tfstate-${var.environment}-${local.expected_account_id}"
    log-forwarder   = "${local.root_resource_prefix}-log-forwarder-tfstate-${var.environment}-${local.expected_account_id}"
    public-registry = "${local.root_resource_prefix}-public-registry-tfstate-${var.environment}-${local.expected_account_id}"
  }

  bucket_names = merge(local.state_bucket_names, {
    etherplan = "${local.root_resource_prefix}-etherplan-${var.environment}-${local.expected_account_id}"
    releases  = "${local.root_resource_prefix}-releases-${var.environment}-${local.expected_account_id}"
  })
}
