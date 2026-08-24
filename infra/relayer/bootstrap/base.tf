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
  source      = "../../modules/oxide-account"
  account_id  = local.account_id
  env_name    = var.env_name
  common_tags = { "oxide:layer" = "relayer" }
}

variable "env_name" { type = string }
variable "ephemeral" {
  type    = bool
  default = false
}
variable "host_instance_type" {
  type    = string
  default = "t3.small"
}
variable "github_owner" {
  type    = string
  default = "aztec-labs-eng"
}
variable "oxide_repo" {
  type    = string
  default = "oxide"
}
