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

# Where this resolver env lives, per infra/resolver/envs.json — the resolver reads its own file, which
# today is a replica of the protocol's. The tfvars carry only the settings the bootstrap has.
locals {
  env_config = jsondecode(file("${path.module}/../../../envs.json"))[var.env_name]
  account_id = local.env_config.account_id
  region     = local.env_config.region
}

# `oxide:layer = resolver` is how a resolver resource is told from a protocol one while both live in
# the same account. It is the tag to filter on when the split finally happens.
module "account" {
  source      = "../../../../modules/oxide-account"
  account_id  = local.account_id
  env_name    = var.env_name
  common_tags = { "oxide:layer" = "resolver" }
}

# The account's GitHub OIDC provider, so a key can grant a workflow signing access. Account-level
# provisioning owned outside oxide-infra — read here, never created, and the plan fails if absent.
data "aws_iam_openid_connect_provider" "github" {
  url = "https://token.actions.githubusercontent.com"
}

locals {
  oidc_provider_arn = data.aws_iam_openid_connect_provider.github.arn
}
