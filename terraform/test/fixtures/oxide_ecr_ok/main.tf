terraform {
  required_version = ">= 1.5.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.40, < 7.0"
    }
  }
}

provider "aws" {
  region                      = "us-east-1"
  access_key                  = "test"
  secret_key                  = "test"
  skip_credentials_validation = true
  skip_requesting_account_id  = true
  skip_metadata_api_check     = true
}

module "ecr" {
  source = "../../../modules/oxide-ecr"

  repositories = {
    "oxide-tee" = {
      description = "Nitro EIF wrapper image."
    }
    "oxide-tee-proxy" = {
      description = "HTTP-to-VSOCK proxy bundle image."
    }
    "oxide-scripts" = {
      description = "Operator scripts image."
    }
  }
  tags = { "oxide:env" = "fixture" }
}
