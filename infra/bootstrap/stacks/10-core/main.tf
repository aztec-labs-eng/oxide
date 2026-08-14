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
  region              = var.region
  allowed_account_ids = [var.account_id]

  default_tags {
    tags = module.account.default_tags
  }
}

module "account" {
  source              = "../../../modules/oxide-account"
  account_id          = var.account_id
  deployment_env_name = var.deployment_env_name
}

locals {
  app_kms_alias   = "alias/oxide-${var.deployment_env_name}"
  oxide_repo_full = "${var.github_owner}/${var.oxide_repo}"
  deploy_subjects = [
    "repo:${local.oxide_repo_full}:environment:${var.deployment_env_name}",
  ]
}

module "app_kms" {
  source                  = "../../../modules/kms-key"
  description             = "Customer-managed KMS key for oxide ${var.deployment_env_name} workloads (S3, ECR, Secrets Manager, EBS)."
  deletion_window_in_days = var.ephemeral ? 7 : 30
  alias                   = local.app_kms_alias
}

data "aws_iam_openid_connect_provider" "github" {
  url = "https://token.actions.githubusercontent.com"
}

data "aws_iam_policy_document" "deploy_boundary" {
  statement {
    sid    = "DeployServiceCeiling"
    effect = "Allow"
    actions = [
      "s3:*",
      "ecr:*",
      "ssm:*",
      "ec2:*",
      "secretsmanager:*",
      "cloudfront:*",
      "kms:*",
      "logs:*",
      "lambda:*",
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
    resources = ["*"]
  }

  statement {
    sid    = "DenyIamAndOrgWrites"
    effect = "Deny"
    actions = [
      "iam:CreateRole",
      "iam:DeleteRole",
      "iam:UpdateRole",
      "iam:UpdateAssumeRolePolicy",
      "iam:AttachRolePolicy",
      "iam:DetachRolePolicy",
      "iam:PutRolePolicy",
      "iam:DeleteRolePolicy",
      "iam:PutRolePermissionsBoundary",
      "iam:DeleteRolePermissionsBoundary",
      "iam:CreatePolicy",
      "iam:DeletePolicy",
      "iam:CreatePolicyVersion",
      "iam:DeletePolicyVersion",
      "iam:CreateUser",
      "iam:DeleteUser",
      "iam:CreateAccessKey",
      "iam:PutUserPolicy",
      "iam:AttachUserPolicy",
      "iam:CreateInstanceProfile",
      "iam:DeleteInstanceProfile",
      "iam:AddRoleToInstanceProfile",
      "iam:RemoveRoleFromInstanceProfile",
      "iam:CreateOpenIDConnectProvider",
      "iam:DeleteOpenIDConnectProvider",
      "organizations:*",
      "account:*",
    ]
    resources = ["*"]
  }
}

resource "aws_iam_policy" "deploy_boundary" {
  name        = "oxide-deploy-boundary"
  description = "Permissions boundary for the oxide deploy role. Caps effective permissions and denies IAM mutation."
  policy      = data.aws_iam_policy_document.deploy_boundary.json
}

module "deploy_oidc" {
  source       = "../../../modules/github-oidc"
  account_id   = var.account_id
  github_owner = var.github_owner
  github_repo  = var.oxide_repo
  provider_arn = data.aws_iam_openid_connect_provider.github.arn

  roles = {
    deploy = {
      description          = "Scoped per-version deploy role for ${var.deployment_env_name}. Policies are attached by the 30-access stack."
      subject_patterns     = local.deploy_subjects
      max_session_seconds  = 21600
      permissions_boundary = aws_iam_policy.deploy_boundary.arn
    }
  }
}

module "shared_config" {
  source              = "../../../modules/ssm-params"
  deployment_env_name = var.deployment_env_name

  parameters = {
    "l1/chain-id" = {
      description = "L1 chain ID shared across versions."
      value       = var.l1_chain_id
    }
    "shared/kms-key-arn" = {
      description = "App CMK ARN."
      value       = module.app_kms.arn
    }
    "shared/kms-alias" = {
      description = "App CMK alias."
      value       = module.app_kms.alias_name
    }
    "shared/deploy-role-arn" = {
      description = "Scoped deploy role ARN."
      value       = module.deploy_oidc.role_arns["deploy"]
    }
  }
}

variable "account_id" {
  type = string
  validation {
    condition     = can(regex("^[0-9]{12}$", var.account_id))
    error_message = "account_id must be a 12-digit AWS account ID."
  }
}

variable "deployment_env_name" {
  type = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,30}$", var.deployment_env_name))
    error_message = "deployment_env_name must be 2-31 lowercase letters, digits, or hyphens."
  }
}

variable "ephemeral" {
  type    = bool
  default = false
}

variable "region" {
  type    = string
  default = "us-east-1"
}

variable "l1_chain_id" {
  type    = string
  default = "11155111"
}

variable "ec2_key_name" { type = string }
variable "svc_host_instance_type" { type = string }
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

output "app_kms_key_arn" {
  value = module.app_kms.arn
}

output "deploy_role_arn" {
  value = module.deploy_oidc.role_arns["deploy"]
}

output "deploy_boundary_policy_arn" {
  value = aws_iam_policy.deploy_boundary.arn
}
