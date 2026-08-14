terraform {
  required_version = ">= 1.15.0, < 1.16.0"
  required_providers {
    aws    = { source = "hashicorp/aws", version = ">= 5.40, < 7.0" }
    random = { source = "hashicorp/random", version = ">= 3.6, < 4.0" }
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
variable "l1_chain_id" { type = string }
variable "svc_host_instance_type" { type = string }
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
variable "vpc_cidr" {
  type    = string
  default = "10.20.0.0/16"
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
