terraform {
  required_version = ">= 1.5.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
  backend "s3" {
    bucket       = "oxidepoc-tee-tfstate-dev-537528034684"
    region       = "eu-west-2"
    use_lockfile = true
    encrypt      = true
  }
}

provider "aws" {
  region              = var.aws_region
  allowed_account_ids = ["537528034684"]
  default_tags {
    tags = {
      Project   = "oxide-tee"
      FleetId   = var.fleet_id
      ManagedBy = "terraform"
      Stack     = "releases"
    }
  }
}

locals {
  name = "oxide-tee-${var.fleet_id}"
}

resource "terraform_data" "namespace" {
  input            = var.fleet_id
  triggers_replace = [var.fleet_id]
  lifecycle { prevent_destroy = true }
}
