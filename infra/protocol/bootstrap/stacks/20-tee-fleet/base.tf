terraform {
  required_version = ">= 1.15.0, < 1.16.0"
  required_providers {
    aws      = { source = "hashicorp/aws", version = ">= 5.40, < 7.0" }
    external = { source = "hashicorp/external", version = ">= 2.3, < 3.0" }
  }
  backend "s3" {}
}
provider "aws" {
  region              = local.region
  allowed_account_ids = [local.account_id]
  default_tags { tags = module.account.default_tags }
}
locals {
  env_config = yamldecode(file("${path.module}/../../../../environments.yaml")).environments[var.env_name].aws
  account_id = local.env_config.account_id
  region     = local.env_config.region
}

module "account" {
  source     = "../../../../modules/oxide-account"
  account_id = local.account_id
  env_name   = var.env_name
}
variable "env_name" { type = string }
variable "environment_tier" {
  type = string
  validation {
    condition     = contains(["development", "testnet", "production"], var.environment_tier)
    error_message = "environment_tier must be development, testnet, or production."
  }
}
variable "l1_chain_id" { type = string }
variable "tee_fleet_container_insights" {
  type    = bool
  default = null
}
variable "geo_blocked_countries" {
  type    = list(string)
  default = null
}
variable "certificate_primary_domain" {
  description = "Exact ACM primary name; empty disables public HTTPS."
  type        = string
  default     = ""
}

variable "certificate_subject_alternative_names" {
  description = "Exact ACM SAN set."
  type        = list(string)
  default     = []
}

variable "fleet_domain_name" {
  description = "Fleet DNS apex; empty enables HTTP only."
  type        = string
  default     = ""
}

check "fleet_https_config_complete" {
  assert {
    condition     = (var.fleet_domain_name == "") == (var.certificate_primary_domain == "")
    error_message = "fleet_domain_name and certificate_primary_domain must either both be set or both be empty."
  }
}

variable "ephemeral" {
  type    = bool
  default = false
}
