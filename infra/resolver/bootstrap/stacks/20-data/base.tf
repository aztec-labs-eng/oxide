terraform {
  required_version = ">= 1.15.0, < 1.16.0"
  required_providers {
    aws    = { source = "hashicorp/aws", version = ">= 5.40, < 7.0" }
    random = { source = "hashicorp/random", version = ">= 3.6, < 4.0" }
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
  source      = "../../../../modules/oxide-account"
  account_id  = local.account_id
  env_name    = var.env_name
  common_tags = { "oxide:layer" = "resolver" }
}

variable "env_name" { type = string }
variable "svc_host_instance_type" {
  type    = string
  default = "t3.2xlarge"
}
variable "ephemeral" {
  type    = bool
  default = false
}
variable "geo_blocked_countries" {
  type    = list(string)
  default = []
}
variable "resolver_gateway_reserved_concurrency" {
  type    = number
  default = 60
  validation {
    condition     = var.resolver_gateway_reserved_concurrency >= 1 && var.resolver_gateway_reserved_concurrency <= 200
    error_message = "resolver_gateway_reserved_concurrency must be between 1 and 200."
  }
}
variable "resolver_api_throttle_rate" {
  type    = number
  default = 2
  validation {
    condition     = var.resolver_api_throttle_rate > 0
    error_message = "resolver_api_throttle_rate must be positive."
  }
}
variable "resolver_api_throttle_burst" {
  type    = number
  default = 50
  validation {
    condition     = var.resolver_api_throttle_burst >= 1
    error_message = "resolver_api_throttle_burst must be at least 1."
  }
}
