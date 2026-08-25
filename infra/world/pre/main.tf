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
  source     = "../../modules/oxide-account"
  account_id = local.account_id
  env_name   = var.env_name
}

locals {
  env_config = yamldecode(file("${path.module}/../../environments.yaml")).environments[var.env_name].aws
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
  source       = "../../modules/github-oidc"
  account_id   = local.account_id
  github_owner = var.github_owner
  github_repo  = var.oxide_repo
  provider_arn = data.aws_iam_openid_connect_provider.github.arn

  roles = {
    ("ci-readonly-${var.env_name}") = {
      description      = "Read-only access for plan-only infra CI."
      subject_patterns = local.ci_subjects
      managed_policy_arns = [
        "arn:aws:iam::aws:policy/ReadOnlyAccess",
      ]
    }
  }
}

# The throwaway image-builder instance (`oxide build --remote`). World-owned because the builder
# pushes to every tree's ECR repos, which all follow the oxide-*-<env> name pattern; the pattern
# grant keeps this root free of any dependency on the trees that apply after it.
data "aws_iam_policy_document" "builder_trust" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ec2.amazonaws.com"]
    }
  }
}

data "aws_iam_policy_document" "builder" {
  statement {
    sid       = "EcrAuth"
    actions   = ["ecr:GetAuthorizationToken"]
    resources = ["*"]
  }
  statement {
    sid = "EcrPushPull"
    actions = [
      "ecr:DescribeImages",
      "ecr:BatchCheckLayerAvailability",
      "ecr:GetDownloadUrlForLayer",
      "ecr:BatchGetImage",
      "ecr:InitiateLayerUpload",
      "ecr:UploadLayerPart",
      "ecr:CompleteLayerUpload",
      "ecr:PutImage",
    ]
    resources = ["arn:aws:ecr:${local.region}:${local.account_id}:repository/oxide-*-${var.env_name}"]
  }
  statement {
    sid       = "TokenHandoff"
    actions   = ["ssm:GetParameter"]
    resources = ["arn:aws:ssm:${local.region}:${local.account_id}:parameter/oxide/${var.env_name}/builder/*"]
  }
  statement {
    sid = "SsmCommandOutput"
    actions = [
      "logs:CreateLogGroup",
      "logs:CreateLogStream",
      "logs:PutLogEvents",
      "logs:DescribeLogGroups",
      "logs:DescribeLogStreams",
    ]
    resources = [
      "arn:aws:logs:${local.region}:${local.account_id}:log-group:/aws/ssm/*",
      "arn:aws:logs:${local.region}:${local.account_id}:log-group:/aws/ssm/*:*",
    ]
  }
}

resource "aws_iam_role" "builder" {
  name               = "oxide-builder-${var.env_name}"
  description        = "Instance role for throwaway oxide image builders (oxide build --remote)."
  assume_role_policy = data.aws_iam_policy_document.builder_trust.json
}

resource "aws_iam_role_policy" "builder" {
  name   = "builder"
  role   = aws_iam_role.builder.id
  policy = data.aws_iam_policy_document.builder.json
}

resource "aws_iam_role_policy_attachment" "builder_ssm_core" {
  role       = aws_iam_role.builder.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

resource "aws_iam_instance_profile" "builder" {
  name = "oxide-builder-${var.env_name}"
  role = aws_iam_role.builder.name
}

# The env CMK. World-owned because every tree encrypts under it: protocol buckets and slots read it
# by alias, and the env-wide secret slots below are its first world-side tenants.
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
  source                  = "../../modules/kms-key"
  description             = "Customer-managed KMS key for oxide ${var.env_name} workloads (S3, ECR, Secrets Manager, EBS)."
  deletion_window_in_days = var.ephemeral ? 7 : 30
  alias                   = "alias/oxide-${var.env_name}"
  policy_json             = data.aws_iam_policy_document.kms.json
}

# Env-wide secret slots: every tree reads these (protocol/resolver deploys, the relayer host, the TEE
# host). No allowed_reader_arns — the reader roles are created by the trees that apply after this
# root, so access is granted by their identity policies instead of a resource policy here.
module "secrets" {
  for_each = {
    l1-rpc-url        = "Single-node L1 JSON-RPC endpoint. Populated out of band."
    etherscan-api-key = "Etherscan V2 API key. Populated out of band."
  }
  source                  = "../../modules/secrets"
  name                    = "oxide/${var.env_name}/${each.key}"
  description             = each.value
  kms_key_arn             = module.kms.arn
  recovery_window_in_days = var.ephemeral ? 0 : 30
}

module "shared_config" {
  source   = "../../modules/ssm-params"
  env_name = var.env_name
  parameters = {
    "shared/kms-key-arn" = {
      description = "App CMK ARN."
      value       = module.kms.arn
    }
    "shared/kms-alias" = {
      description = "App CMK alias."
      value       = module.kms.alias_name
    }
    "shared/builder/instance-profile-name" = {
      description = "Instance profile for throwaway oxide image builders (oxide build --remote)."
      value       = aws_iam_instance_profile.builder.name
    }
    "shared/builder/role-arn" = {
      description = "Role ARN for throwaway oxide image builders; the deploy role may pass only this builder identity."
      value       = aws_iam_role.builder.arn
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

variable "environment_tier" { type = string }

variable "ephemeral" {
  type    = bool
  default = false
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
  value = module.github_oidc.role_arns["ci-readonly-${var.env_name}"]
}
