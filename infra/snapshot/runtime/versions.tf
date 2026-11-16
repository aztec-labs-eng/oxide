terraform {
  required_version = ">= 1.10.0"
  required_providers {
    aws    = { source = "hashicorp/aws", version = "~> 6.0" }
    random = { source = "hashicorp/random", version = "~> 3.6" }
  }
  backend "s3" {
    use_lockfile = true
    encrypt      = true
  }
}

provider "aws" {
  region = var.aws_region
  default_tags {
    tags = { Project = "oxide-snapshot", Environment = var.environment, RollupVersion = var.rollup_version, ManagedBy = "terraform", Stack = "runtime" }
  }
}

locals {
  # Names with an AWS limit of 32 characters use the short form, as in infra/relayer/runtime.
  name       = "oxide-snapshot-${var.environment}-${var.rollup_version}"
  short      = length(local.name) <= 24 ? local.name : "${substr(local.name, 0, 17)}-${substr(sha1(local.name), 0, 6)}"
  foundation = data.terraform_remote_state.foundation.outputs
  image_uri  = "${local.foundation.repository_url}@${var.image_digest}"
}
