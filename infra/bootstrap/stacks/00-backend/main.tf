terraform {
  required_version = ">= 1.14.0, < 1.15.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.40, < 7.0"
    }
  }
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
  state_bucket_name = var.state_bucket_name != "" ? var.state_bucket_name : "oxide-infra-tfstate-${var.account_id}"
  oxide_repo_full   = "${var.github_owner}/${var.oxide_repo}"
  ci_subjects = [
    "repo:${local.oxide_repo_full}:pull_request",
    "repo:${local.oxide_repo_full}:ref:refs/heads/main",
  ]
}

data "aws_iam_policy_document" "tfstate_kms" {
  statement {
    sid       = "RootAdmin"
    actions   = ["kms:*"]
    resources = ["*"]

    principals {
      type        = "AWS"
      identifiers = ["arn:aws:iam::${var.account_id}:root"]
    }
  }
}

module "tfstate_kms" {
  source      = "../../../modules/kms-key"
  description = "Encrypts oxide-infra Terraform state."
  alias       = var.state_kms_alias
  policy_json = data.aws_iam_policy_document.tfstate_kms.json
}

module "tfstate_bucket" {
  source      = "../../../modules/secure-bucket"
  name        = local.state_bucket_name
  kms_key_arn = module.tfstate_kms.arn
}

resource "aws_dynamodb_table" "tfstate_locks" {
  name         = var.lock_table_name
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "LockID"

  attribute {
    name = "LockID"
    type = "S"
  }

  point_in_time_recovery {
    enabled = true
  }

  server_side_encryption {
    enabled = true
  }

  lifecycle {
    prevent_destroy = true
  }
}

data "aws_iam_openid_connect_provider" "github" {
  url = "https://token.actions.githubusercontent.com"
}

module "github_oidc" {
  source       = "../../../modules/github-oidc"
  account_id   = var.account_id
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

data "aws_iam_policy_document" "tfstate_decrypt" {
  statement {
    sid       = "DecryptTfstate"
    effect    = "Allow"
    actions   = ["kms:Decrypt", "kms:DescribeKey"]
    resources = [module.tfstate_kms.arn]
  }
}

resource "aws_iam_role_policy" "ci_readonly_tfstate_decrypt" {
  name   = "tfstate-decrypt"
  role   = module.github_oidc.role_names["ci-readonly"]
  policy = data.aws_iam_policy_document.tfstate_decrypt.json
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

variable "region" {
  type    = string
  default = "us-east-1"
}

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

variable "github_owner" {
  type    = string
  default = "aztec-labs-eng"
}

variable "oxide_repo" {
  type    = string
  default = "oxide"
}

variable "state_bucket_name" {
  type    = string
  default = ""
}

variable "lock_table_name" {
  type    = string
  default = "oxide-infra-tfstate-locks"
}

variable "state_kms_alias" {
  type    = string
  default = "alias/oxide-infra-tfstate"
}

output "backend_config" {
  value = {
    bucket         = local.state_bucket_name
    region         = var.region
    dynamodb_table = var.lock_table_name
    kms_key_id     = var.state_kms_alias
    encrypt        = true
  }
}

output "ci_role_arn" {
  value = module.github_oidc.role_arns["ci-readonly"]
}
