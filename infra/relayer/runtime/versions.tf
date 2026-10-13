terraform {
  required_version = ">= 1.10.0"
  required_providers {
    aws = { source = "hashicorp/aws", version = "~> 6.0" }
  }
  backend "s3" {
    use_lockfile = true
    encrypt      = true
  }
}

provider "aws" {
  region = var.aws_region
  default_tags {
    tags = { Project = "oxide-relayer", Environment = var.environment, RelayerId = var.relayer_id, ManagedBy = "terraform", Stack = "runtime" }
  }
}

locals {
  # Every resource name starts with the unit's full name. Names with an AWS limit of 64 characters or fewer use
  # the short form: the full name when it fits in 24 characters, otherwise a hashed prefix of it.
  name       = "oxide-relayer-${var.environment}-${var.relayer_id}"
  short      = length(local.name) <= 24 ? local.name : "${substr(local.name, 0, 17)}-${substr(sha1(local.name), 0, 6)}"
  foundation = data.terraform_remote_state.foundation.outputs
  image_uri  = "${local.foundation.repository_url}@${var.image_digest}"
}
