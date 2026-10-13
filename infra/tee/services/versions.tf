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

locals {
  ssm_prefix = "${jsondecode(file("${path.module}/../../../environments/profiles/${var.environment}.json")).ssmRoot}/${var.environment}"
}

data "aws_ssm_parameter" "tee_ingress_certificate_arn" {
  name = "${local.ssm_prefix}/shared/tee/ingress-certificate-arn"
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
  # Every resource name starts with the unit's full name. Names with an AWS limit of 64 characters or fewer use
  # the short form: the full name when it fits in 24 characters, otherwise a hashed prefix of it.
  name  = "oxide-tee-${var.environment}-${var.fleet_id}"
  short = length(local.name) <= 24 ? local.name : "${substr(local.name, 0, 17)}-${substr(sha1(local.name), 0, 6)}"
  # The releases root names each host pool the same way through the tee_host_pool module.
  asg_names = { for release in var.releases : release.id => "${local.short}-${release.id}" }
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
      # The TeeRegistry accepts one PCR0. Each release has the PCR0 of the bridge factory whose TeeRegistry the
      # registrar uses.
      condition = alltrue([for release in var.releases :
        try(local.hosts[release.id].hostReleaseId == release.id &&
          local.hosts[release.id].environment == var.environment &&
          local.bridge_factory.kind == "bridgeFactory" &&
          local.bridge_factory.environment == var.environment &&
          lower(local.bridge_factory.teeRegistry) == var.tee_registry.address &&
          lower(local.bridge_factory.teeRegistryDeployment.codeHash) == var.tee_registry.code_hash &&
          local.bridge_factory.l1ChainId == var.tee_registry.l1_chain_id &&
        lower(local.bridge_factory.pcr0) == lower(local.hosts[release.id].measurements.PCR0), false)
      ])
      error_message = "Each host release must have the PCR0 of the fleet's bridge factory TeeRegistry."
    }
    precondition {
      condition     = var.registrar_desired_count == 0 || length(data.terraform_remote_state.platform.outputs.registrar_rpc_cidrs) > 0
      error_message = "Add reviewed registrar RPC egress CIDRs to the platform defaults before starting the registrar."
    }
  }
}
