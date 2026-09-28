terraform {
  required_version = ">= 1.5.0"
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
    tags = { Project = "oxide-resolver", Environment = var.environment, NamestackId = var.namestack_id, ManagedBy = "terraform", Stack = "foundation" }
  }
}

locals {
  name = "oxide-resolver-${var.environment}-${var.namestack_id}"
}
