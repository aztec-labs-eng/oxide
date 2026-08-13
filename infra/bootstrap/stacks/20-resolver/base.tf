terraform {
  required_version = ">= 1.14.0, < 1.15.0"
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
variable "vpc_cidr" {
  type    = string
  default = "10.42.0.0/16"
}
variable "resolver_gateway_reserved_concurrency" {
  type    = number
  default = 4
}
variable "resolver_api_throttle_rate" {
  type    = number
  default = 0.5
}
variable "resolver_api_throttle_burst" {
  type    = number
  default = 1
}
variable "budget_limit_usd" {
  type    = number
  default = 250
}
variable "budget_alert_email" {
  type    = string
  default = ""
}
