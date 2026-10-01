terraform {
  required_version = ">= 1.10.0"
  required_providers {
    aws = { source = "hashicorp/aws", version = "~> 6.0" }
  }
  # bucket, region and key come from apply_tee.sh as -backend-config values.
  backend "s3" {
    use_lockfile = true
    encrypt      = true
  }
}

provider "aws" {
  region              = var.aws_region
  allowed_account_ids = [var.expected_account_id]
  default_tags {
    tags = { Project = "oxide-tee", FleetId = var.fleet_id, Environment = var.environment, ManagedBy = "terraform", Stack = "services" }
  }
}

data "aws_ssm_parameter" "tee_ingress_certificate_arn" {
  name = "/oxide/${var.environment}/shared/tee/ingress-certificate-arn"
}

data "terraform_remote_state" "platform" {
  backend = "s3"
  config = {
    bucket = var.platform_state_bucket
    key    = "tee/${var.environment}/${var.fleet_id}/platform/terraform.tfstate"
    region = var.aws_region
  }
}

locals {
  name = "oxide-tee-${var.fleet_id}"
}

resource "terraform_data" "namespace" {
  input            = var.fleet_id
  triggers_replace = [var.fleet_id]

  lifecycle {
    prevent_destroy = true
    precondition {
      condition     = data.terraform_remote_state.platform.outputs.fleet_id == var.fleet_id
      error_message = "Services fleet_id must match the selected platform state."
    }
    precondition {
      condition = alltrue([for release in var.releases :
        release.asg_name == "${local.name}-${release.id}" &&
        try(local.hosts[release.id].hostReleaseId == release.id &&
          local.hosts[release.id].core == release.core &&
          contains([2, 3], local.cores[release.id].schemaVersion) &&
        local.cores[release.id].environment == var.environment, false)
      ])
      error_message = "Host, core, and ASG identities must agree."
    }
    precondition {
      condition     = var.registrar_desired_count == 0 || length(data.terraform_remote_state.platform.outputs.registrar_rpc_cidrs) > 0
      error_message = "Add reviewed registrar RPC egress CIDRs to the platform defaults before starting the registrar."
    }
  }
}
