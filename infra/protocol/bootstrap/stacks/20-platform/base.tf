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
variable "environment_tier" { type = string }
variable "l1_chain_id" { type = string }
variable "tee_fleet_container_insights" {
  type    = bool
  default = null
}
variable "geo_blocked_countries" {
  type    = list(string)
  default = null
}
variable "ephemeral" {
  type    = bool
  default = false
}
variable "budget_limit_usd" {
  type    = number
  default = 500
  validation {
    condition     = var.budget_limit_usd > 0
    error_message = "budget_limit_usd must be positive."
  }
}
variable "budget_alert_email" {
  type    = string
  default = ""
}
