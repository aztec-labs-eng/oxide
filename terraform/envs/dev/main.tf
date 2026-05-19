locals {
  account_id = "694559095512"
  env_name   = "dev"
  region     = "us-east-1"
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
  env_name   = local.env_name
  region     = local.region
}

module "github_oidc" {
  source     = "../../modules/github-oidc"
  account_id = local.account_id

  roles = {
    "ci-readonly-dev" = {
      description      = "Read-only access to the dev account from PR validation jobs."
      subject_patterns = ["repo:aztec-labs-eng/oxide:pull_request"]
      managed_policy_arns = [
        "arn:aws:iam::aws:policy/ReadOnlyAccess",
      ]
    }

    "cd-infra-dev" = {
      description      = "terraform apply against the dev env on every merge to main."
      subject_patterns = ["repo:aztec-labs-eng/oxide:ref:refs/heads/main"]
      managed_policy_arns = [
        "arn:aws:iam::aws:policy/AdministratorAccess",
      ]
    }
  }
}

module "envs" {
  source = "../../modules/env-registry"

  envs = {
    local = {
      account_id = "local"
      aws_region = "us-east-1"
      l1         = { chain_id = 31337 }
      l2         = { chain_id = 31337 }
    }
    dev = {
      account_id = local.account_id
      aws_region = local.region
      l1         = { chain_id = 11155111 }
      l2         = { chain_id = 11155111 }
    }
    staging = {
      account_id = "TBD"
      aws_region = "us-east-1"
      l1         = { chain_id = 11155111 }
      l2         = { chain_id = 11155111 }
    }
    prod = {
      account_id = "TBD"
      aws_region = "us-east-1"
      l1         = { chain_id = 1 }
      l2         = { chain_id = 1 }
    }
  }
}
