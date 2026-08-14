terraform {
  required_version = ">= 1.15.0, < 1.16.0"
  required_providers {
    aws = { source = "hashicorp/aws", version = ">= 5.40, < 7.0" }
  }
  backend "s3" {}
}

provider "aws" {
  region              = var.region
  allowed_account_ids = [var.account_id]
  default_tags { tags = module.account.default_tags }
}

module "account" {
  source              = "../../../modules/oxide-account"
  account_id          = var.account_id
  deployment_env_name = var.deployment_env_name
}

variable "account_id" { type = string }
variable "deployment_env_name" { type = string }
variable "region" { type = string }
variable "ec2_key_name" { type = string }
variable "svc_host_instance_type" { type = string }
variable "l1_chain_id" { type = string }
variable "tee_fleet_container_insights" {
  type    = bool
  default = false
}
variable "geo_blocked_countries" {
  type    = list(string)
  default = []
}
variable "ephemeral" {
  type    = bool
  default = false
}
