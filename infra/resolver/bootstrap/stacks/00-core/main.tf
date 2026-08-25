locals {
  kms_alias = "alias/oxide-resolver-${var.env_name}"
  repo_full = "${var.github_owner}/${var.oxide_repo}"

  # Logical names. ECR repository names are account-global, so the physical repo is
  # `<name>-<env>`; the SSM handle keeps the logical name so readers stay env-agnostic.
  repositories = {
    oxide-account-service  = "account-service image: bundler + paymaster + domain signer."
    oxide-resolver-service = "resolver-service image: ENS CCIP gateway + SIPA watcher."
  }
}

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
  description             = "Customer-managed KMS key for the oxide ${var.env_name} resolver (ECR, Secrets Manager, S3)."
  deletion_window_in_days = var.ephemeral ? 7 : 30
  alias                   = local.kms_alias
  policy_json             = data.aws_iam_policy_document.kms.json
}

module "ecr" {
  source = "../../../../modules/oxide-ecr"
  repositories = {
    for name, description in local.repositories : "${name}-${var.env_name}" => { description = description }
  }
  kms_key_arn  = module.kms.arn
  force_delete = var.ephemeral
}

data "aws_iam_openid_connect_provider" "github" {
  url = "https://token.actions.githubusercontent.com"
}

module "deploy_boundary" {
  source     = "../../../../modules/deploy-boundary"
  name       = "oxide-resolver-deploy-boundary-${var.env_name}"
  deployable = "oxide resolver"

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
    "apigateway:*",
    "rds:*",
    "elasticache:*",
    "dynamodb:GetItem",
    "dynamodb:PutItem",
    "dynamodb:DeleteItem",
    "sts:GetCallerIdentity",
    "iam:PassRole",
    "iam:GetRole",
    "iam:GetRolePolicy",
    "iam:ListRolePolicies",
    "iam:GetInstanceProfile",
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
    ("resolver-deploy-${var.env_name}") = {
      description          = "Scoped resolver deploy role for ${var.env_name}. Policies are attached by the resolver access stack."
      subject_patterns     = ["repo:${local.repo_full}:environment:${var.env_name}"]
      max_session_seconds  = 21600
      permissions_boundary = module.deploy_boundary.arn
    }
  }
}

module "shared_config" {
  source   = "../../../../modules/ssm-params"
  env_name = var.env_name
  parameters = merge(
    {
      for name, _ in local.repositories : "resolver/ecr/${name}-uri" => {
        description = "ECR repository URI for ${name}."
        value       = module.ecr.repository_urls["${name}-${var.env_name}"]
      }
    },
    {
      "resolver/kms-key-arn"     = { description = "App-layer CMK ARN.", value = module.kms.arn }
      "resolver/kms-alias"       = { description = "App-layer CMK alias.", value = module.kms.alias_name }
      "resolver/deploy-role-arn" = { description = "App-layer deploy role ARN.", value = module.deploy_oidc.role_arns["resolver-deploy-${var.env_name}"] }
    }
  )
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
  value = module.deploy_oidc.role_arns["resolver-deploy-${var.env_name}"]
}

output "deploy_boundary_policy_arn" {
  value = module.deploy_boundary.arn
}
