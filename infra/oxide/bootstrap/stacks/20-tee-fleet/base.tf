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
# The fleet's HTTPS capability, as three handles the account's DNS root owns. Declared here and published
# empty when the env has none, so the version root can read them unconditionally — a `data` source on an
# absent parameter fails hard, and an env without DNS is the normal case rather than an error.
variable "fleet_certificate_arn" {
  description = "ACM certificate for *.<fleet_domain_name>, in this region. Empty leaves the fleet on HTTP."
  type        = string
  default     = ""
}

variable "fleet_hosted_zone_id" {
  description = "Public hosted zone the per-version A records are written into. Empty leaves the fleet on HTTP."
  type        = string
  default     = ""
}

variable "fleet_domain_name" {
  description = "Zone apex the per-version names hang off, e.g. `v4.<fleet_domain_name>`."
  type        = string
  default     = ""
}

variable "ephemeral" {
  type    = bool
  default = false
}
