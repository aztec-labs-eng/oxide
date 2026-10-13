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
    tags = { Project = "oxide-relayer", Environment = var.environment, RelayerId = var.relayer_id, ManagedBy = "terraform", Stack = "foundation" }
  }
}

locals {
  name = "oxide-relayer-${var.environment}-${var.relayer_id}"
}
