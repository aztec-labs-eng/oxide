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
  env_config = yamldecode(file("${path.module}/../../environments.yaml")).environments[var.env_name].aws
  account_id = local.env_config.account_id
  region     = local.env_config.region
}

module "account" {
  source     = "../../modules/oxide-account"
  account_id = local.account_id
  env_name   = var.env_name
}
variable "env_name" { type = string }
variable "environment_tier" { type = string }
variable "registrar_eth_low_threshold" {
  description = "Registrar ETH balance alarm threshold, in ETH. Keep aligned with the funding policy's tee-registrar minimum, or the alarm sits permanently in ALARM."
  type        = number
  default     = 0.05
}
variable "ephemeral" {
  type    = bool
  default = false
}
