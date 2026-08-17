locals {
  kms_alias = "alias/oxide-resolver-${var.env_name}"
  repo_full = "${var.github_owner}/${var.oxide_repo}"

  # The resolver's own images. The four tee repositories stay with the protocol and the relayer's
  # is in the relayer's tree.
  repositories = {
    oxide-account-service  = "account-service image: bundler + paymaster + domain signer."
    oxide-resolver-service = "resolver-service image: ENS CCIP gateway + SIPA watcher."
  }
}

# The resolver's CMK. Its policy names no distribution: CloudFront is admitted by source account, so
# a site can be added or moved without editing the key.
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
    for name, description in local.repositories : name => { description = description }
  }
  kms_key_arn  = module.kms.arn
  force_delete = var.ephemeral
}

data "aws_iam_openid_connect_provider" "github" {
  url = "https://token.actions.githubusercontent.com"
}

# The resolver's ceiling. Narrower than the protocol's: it runs no fleet, so there is no ECS, no
# autoscaling and no attestation surface in it.
module "deploy_boundary" {
  source     = "../../../../modules/deploy-boundary"
  name       = "oxide-resolver-deploy-boundary"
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
    "sts:GetCallerIdentity",
    "iam:PassRole",
    "iam:GetRole",
    "iam:GetRolePolicy",
    "iam:ListRolePolicies",
    "iam:GetInstanceProfile",
    "iam:CreateServiceLinkedRole",
  ]
}

# `oxide-resolver-deploy` is minted here, with its boundary and its trust, and granted in `30-access` —
# the same identity-before-access split the protocol's `10-core` and `30-access` use, and for the
# same reason: the grants name resources the later stacks create.
module "deploy_oidc" {
  source       = "../../../../modules/github-oidc"
  account_id   = local.account_id
  github_owner = var.github_owner
  github_repo  = var.oxide_repo
  provider_arn = data.aws_iam_openid_connect_provider.github.arn

  roles = {
    resolver-deploy = {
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
      for name, repository in module.ecr.repository_urls : "resolver/ecr/${name}-uri" => {
        description = "ECR repository URI for ${name}."
        value       = repository
      }
    },
    {
      "resolver/kms-key-arn"     = { description = "App-layer CMK ARN.", value = module.kms.arn }
      "resolver/kms-alias"       = { description = "App-layer CMK alias.", value = module.kms.alias_name }
      "resolver/deploy-role-arn" = { description = "App-layer deploy role ARN.", value = module.deploy_oidc.role_arns["resolver-deploy"] }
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
  value = module.deploy_oidc.role_arns["resolver-deploy"]
}

output "deploy_boundary_policy_arn" {
  value = module.deploy_boundary.arn
}
