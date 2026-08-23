terraform {
  required_version = ">= 1.15.0, < 1.16.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.40, < 7.0"
    }
  }

  backend "s3" {}
}

provider "aws" {
  region              = local.region
  allowed_account_ids = [local.account_id]

  default_tags {
    tags = module.account.default_tags
  }
}

module "account" {
  source     = "../../../../modules/oxide-account"
  account_id = local.account_id
  env_name   = var.env_name
}

locals {
  env_config = yamldecode(file("${path.module}/../../../deploy.yaml")).environments[var.env_name].aws
  account_id = local.env_config.account_id
  region     = local.env_config.region

  oxide_repo_full = "${var.github_owner}/${var.oxide_repo}"
  ci_subjects = [
    "repo:${local.oxide_repo_full}:pull_request",
    "repo:${local.oxide_repo_full}:ref:refs/heads/main",
  ]
}

data "aws_iam_openid_connect_provider" "github" {
  url = "https://token.actions.githubusercontent.com"
}

module "github_oidc" {
  source       = "../../../../modules/github-oidc"
  account_id   = local.account_id
  github_owner = var.github_owner
  github_repo  = var.oxide_repo
  provider_arn = data.aws_iam_openid_connect_provider.github.arn

  roles = {
    "ci-readonly" = {
      description      = "Read-only access for plan-only infra CI."
      subject_patterns = local.ci_subjects
      managed_policy_arns = [
        "arn:aws:iam::aws:policy/ReadOnlyAccess",
      ]
    }
  }
}

# Claim records for the irreversible on-chain deploy tasks. DynamoDB rather than SSM because a claim
# needs a conditional put; here rather than the tee-fleet tree because the contracts it records
# outlive every per-version stack.
resource "aws_dynamodb_table" "deploy_ledger" {
  name         = "oxide-deploy-ledger-${var.env_name}"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "TaskKey"

  attribute {
    name = "TaskKey"
    type = "S"
  }

  # lifecycle.prevent_destroy cannot be conditional, and ephemeral envs do destroy this stack.
  deletion_protection_enabled = !var.ephemeral
}

variable "env_name" {
  type = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,30}$", var.env_name))
    error_message = "env_name must be 2-31 lowercase letters, digits, or hyphens."
  }
}

variable "ephemeral" {
  type    = bool
  default = false
}

variable "l1_chain_id" { type = string }
variable "tee_fleet_container_insights" {
  type    = bool
  default = false
}
variable "geo_blocked_countries" {
  type    = list(string)
  default = []
}

variable "github_owner" {
  type    = string
  default = "aztec-labs-eng"
}

variable "oxide_repo" {
  type    = string
  default = "oxide"
}

output "ci_role_arn" {
  value = module.github_oidc.role_arns["ci-readonly"]
}
