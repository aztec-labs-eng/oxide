terraform {
  required_version = ">= 1.15.0, < 1.16.0"
  required_providers {
    aws = { source = "hashicorp/aws", version = ">= 5.40, < 7.0" }
  }
  backend "s3" {}
}
provider "aws" {
  region              = local.region
  allowed_account_ids = [local.account_id]
  default_tags { tags = module.account.default_tags }
}
# Where this env lives, per infra/oxide/envs.json — the one file every root reads. The tfvars
# carry only the settings the bootstrap alone has.
locals {
  env_config = jsondecode(file("${path.module}/../../../envs.json"))[var.env_name]
  account_id = local.env_config.account_id
  region     = local.env_config.region
}

module "account" {
  source     = "../../../../modules/oxide-account"
  account_id = local.account_id
  env_name   = var.env_name
}
variable "env_name" { type = string }
variable "l1_chain_id" { type = string }
variable "tee_fleet_container_insights" {
  type    = bool
  default = false
}
variable "geo_blocked_countries" {
  type    = list(string)
  default = []
}
# The fleet's HTTPS capability: two choices the env makes. The hosted zone is not one of them — it is a fact
# about the apex, so it is looked up where it is used and cannot name a zone that does not serve the name.
variable "fleet_certificate_arn" {
  description = "ACM certificate for `*.<fleet_domain_name>`, in this env's region. Empty leaves the fleet on HTTP."
  type        = string
  default     = ""
}

variable "fleet_domain_name" {
  description = "Zone apex the per-version fleet names hang off, e.g. `v4.<fleet_domain_name>`. Empty leaves the fleet on HTTP."
  type        = string
  default     = ""
}

check "fleet_https_config_complete" {
  assert {
    condition     = (var.fleet_domain_name == "") == (var.fleet_certificate_arn == "")
    error_message = "fleet_domain_name and fleet_certificate_arn must either both be set or both be empty."
  }
}

check "fleet_certificate_scope" {
  assert {
    condition = var.fleet_certificate_arn == "" || startswith(
      var.fleet_certificate_arn,
      "arn:aws:acm:${local.region}:${local.account_id}:certificate/",
    )
    error_message = "fleet_certificate_arn must name an ACM certificate in this environment's account and region."
  }
}

variable "ephemeral" {
  type    = bool
  default = false
}
