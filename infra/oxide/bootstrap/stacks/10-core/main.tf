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

locals {
  kms_alias       = "alias/oxide-${var.env_name}"
  oxide_repo_full = "${var.github_owner}/${var.oxide_repo}"
  deploy_subjects = [
    "repo:${local.oxide_repo_full}:environment:${var.env_name}",
  ]
}

# The policy admits CloudFront by source account, not by distribution ARN: by account it does not
# care which root, or which layer, a site lives in.
data "aws_iam_policy_document" "kms" {
  statement {
    sid       = "EnableIAMUserPermissions"
    actions   = ["kms:*"]
    resources = ["*"]
    principals {
      type        = "AWS"
      identifiers = ["arn:aws:iam::${local.account_id}:root"]
    }
  }
  statement {
    sid       = "AllowCloudFrontDecrypt"
    actions   = ["kms:Decrypt"]
    resources = ["*"]
    principals {
      type        = "Service"
      identifiers = ["cloudfront.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "AWS:SourceAccount"
      values   = [local.account_id]
    }
  }
}

module "kms" {
  source                  = "../../../../modules/kms-key"
  description             = "Customer-managed KMS key for oxide ${var.env_name} workloads (S3, ECR, Secrets Manager, EBS)."
  deletion_window_in_days = var.ephemeral ? 7 : 30
  alias                   = local.kms_alias
  policy_json             = data.aws_iam_policy_document.kms.json
}

data "aws_iam_openid_connect_provider" "github" {
  url = "https://token.actions.githubusercontent.com"
}

module "deploy_boundary" {
  source     = "../../../../modules/deploy-boundary"
  name       = "oxide-deploy-boundary"
  deployable = "oxide"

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
    # The per-version fleet alarms. The fleet inline policy scopes the writes to oxide-tee-*;
    # without the service here the boundary caps them away and every alarm call is denied.
    "cloudwatch:*",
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
    deploy = {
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
    "shared/kms-key-arn" = {
      description = "App CMK ARN."
      value       = module.kms.arn
    }
    "shared/kms-alias" = {
      description = "App CMK alias."
      value       = module.kms.alias_name
    }
    "shared/deploy-role-arn" = {
      description = "Scoped deploy role ARN."
      value       = module.deploy_oidc.role_arns["deploy"]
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

output "kms_key_arn" {
  value = module.kms.arn
}

output "deploy_role_arn" {
  value = module.deploy_oidc.role_arns["deploy"]
}

output "deploy_boundary_policy_arn" {
  value = module.deploy_boundary.arn
}
