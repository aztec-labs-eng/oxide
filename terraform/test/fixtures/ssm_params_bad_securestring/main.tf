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

# Tries to use SecureString — module precondition must refuse.
module "params" {
  source = "../../../modules/ssm-params"
  env    = "fixture"

  parameters = {
    "secret-thing" = {
      description = "x"
      type        = "SecureString"
      value       = "hunter2"
    }
  }
}
