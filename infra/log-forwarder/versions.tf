terraform {
  required_version = ">= 1.10.0"
  required_providers {
    aws     = { source = "hashicorp/aws", version = "~> 6.0" }
    archive = { source = "hashicorp/archive", version = "~> 2.7" }
  }
  # init sets the bucket, region and the env-specific key. See README.md.
  backend "s3" {
    use_lockfile = true
    encrypt      = true
  }
}

provider "aws" {
  region              = local.profile.region
  allowed_account_ids = [local.profile.accountId]
  default_tags {
    tags = { "oxide:deployment-env" = var.environment }
  }
}
