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

# The account's GitHub OIDC provider, so a key can grant a workflow signing access. Account-level
# provisioning owned outside oxide-infra — read here, never created, and the plan fails if absent.
data "aws_iam_openid_connect_provider" "github" {
  url = "https://token.actions.githubusercontent.com"
}

locals {
  oidc_provider_arn = data.aws_iam_openid_connect_provider.github.arn
}
