terraform {
  required_version = ">= 1.10.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
  # bucket, region and key come from apply_tee.sh as -backend-config values.
  backend "s3" {
    use_lockfile = true
    encrypt      = true
  }
}

provider "aws" {
  region              = var.aws_region
  allowed_account_ids = [var.expected_account_id]
  default_tags {
    tags = {
      Project     = "oxide-tee"
      FleetId     = var.fleet_id
      Environment = var.environment
      ManagedBy   = "terraform"
      Stack       = "releases"
    }
  }
}

locals {
  # Every resource name starts with the unit's full name. Names with an AWS limit of 64 characters or fewer use
  # the short form: the full name when it fits in 24 characters, otherwise a hashed prefix of it.
  name  = "oxide-tee-${var.environment}-${var.fleet_id}"
  short = length(local.name) <= 24 ? local.name : "${substr(local.name, 0, 17)}-${substr(sha1(local.name), 0, 6)}"
}

resource "terraform_data" "namespace" {
  input            = var.fleet_id
  triggers_replace = [var.fleet_id]
  lifecycle { prevent_destroy = true }
}
