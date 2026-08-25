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

locals {
  oxide_repo_full = "${var.github_owner}/${var.oxide_repo}"
  deploy_subjects = [
    "repo:${local.oxide_repo_full}:environment:${var.env_name}",
  ]
}

data "aws_iam_openid_connect_provider" "github" {
  url = "https://token.actions.githubusercontent.com"
}

module "deploy_boundary" {
  source     = "../../../../modules/deploy-boundary"
  name       = "oxide-deploy-boundary-${var.env_name}"
  deployable = "oxide protocol"

  ceiling_actions = [
    "s3:*",
    "ecr:*",
    "ssm:*",
    "ec2:*",
    "secretsmanager:*",
    "cloudfront:*",
    "kms:*",
    "logs:*",
    "lambda:*",
    "cloudwatch:*",
    "dynamodb:GetItem",
    "dynamodb:PutItem",
    "dynamodb:DeleteItem",
    "sts:GetCallerIdentity",
    "iam:PassRole",
    "iam:GetRole",
    "iam:GetRolePolicy",
    "iam:ListRolePolicies",
    "iam:GetInstanceProfile",
    "autoscaling:*",
    "elasticloadbalancing:*",
    "wafv2:AssociateWebACL",
    "wafv2:DisassociateWebACL",
    "wafv2:GetWebACLForResource",
    "ecs:*",
    "events:*",
    "servicediscovery:*",
    "route53:CreateHealthCheck",
    "route53:GetHealthCheck",
    "route53:UpdateHealthCheck",
    "route53:DeleteHealthCheck",
    "iam:CreateServiceLinkedRole",
  ]
}

module "deploy_oidc" {
  source       = "../../../../modules/github-oidc"
  account_id   = local.account_id
  github_owner = var.github_owner
  github_repo  = var.oxide_repo
  provider_arn = data.aws_iam_openid_connect_provider.github.arn

  roles = {
    ("deploy-${var.env_name}") = {
      description          = "Scoped per-version deploy role for ${var.env_name}. Policies are attached by the 30-access stack."
      subject_patterns     = local.deploy_subjects
      max_session_seconds  = 21600
      permissions_boundary = module.deploy_boundary.arn
    }
  }
}

module "shared_config" {
  source   = "../../../../modules/ssm-params"
  env_name = var.env_name

  parameters = {
    "l1/chain-id" = {
      description = "L1 chain ID shared across versions."
      value       = var.l1_chain_id
    }
    "shared/deploy-role-arn" = {
      description = "Scoped deploy role ARN."
      value       = module.deploy_oidc.role_arns["deploy-${var.env_name}"]
    }
  }
}

variable "env_name" {
  type = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,30}$", var.env_name))
    error_message = "env_name must be 2-31 lowercase letters, digits, or hyphens."
  }
}

variable "environment_tier" { type = string }

variable "ephemeral" {
  type    = bool
  default = false
}

variable "l1_chain_id" {
  type    = string
  default = "11155111"
}

variable "tee_fleet_container_insights" {
  type    = bool
  default = null
}
variable "geo_blocked_countries" {
  type    = list(string)
  default = null
}

variable "github_owner" {
  type    = string
  default = "aztec-labs-eng"
}

variable "oxide_repo" {
  type    = string
  default = "oxide"
}

output "deploy_role_arn" {
  value = module.deploy_oidc.role_arns["deploy-${var.env_name}"]
}

output "deploy_boundary_policy_arn" {
  value = module.deploy_boundary.arn
}
