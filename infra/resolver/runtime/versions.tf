terraform {
  required_version = ">= 1.5.0"
  required_providers {
    aws     = { source = "hashicorp/aws", version = "~> 6.0" }
    random  = { source = "hashicorp/random", version = "~> 3.6" }
    archive = { source = "hashicorp/archive", version = "~> 2.7" }
  }
  backend "s3" {
    use_lockfile = true
    encrypt      = true
  }
}
provider "aws" {
  region = var.aws_region
  default_tags {
    tags = { Project = "oxide-resolver", Environment = var.environment, NamestackId = var.namestack_id, ManagedBy = "terraform", Stack = "runtime" }
  }
}
provider "aws" {
  alias  = "use1"
  region = "us-east-1"
  default_tags {
    tags = { Project = "oxide-resolver", Environment = var.environment, NamestackId = var.namestack_id, ManagedBy = "terraform", Stack = "runtime" }
  }
}
locals {
  # Every resource name starts with the unit's full name. Names with an AWS limit of 64 characters or fewer use
  # the short form: the full name when it fits in 24 characters, otherwise a hashed prefix of it.
  name       = "oxide-resolver-${var.environment}-${var.namestack_id}"
  short      = length(local.name) <= 24 ? local.name : "${substr(local.name, 0, 17)}-${substr(sha1(local.name), 0, 6)}"
  foundation = data.terraform_remote_state.foundation.outputs
  image_uri  = "${local.foundation.repository_url}@${var.image_digest}"
}
