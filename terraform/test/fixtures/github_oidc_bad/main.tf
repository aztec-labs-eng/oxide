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

# Deliberately wrong: the trailing `:*` is the foot-gun the module rejects.
module "github_oidc" {
  source     = "../../../modules/github-oidc"
  account_id = "694559095512"

  roles = {
    "ci-wildcard" = {
      description      = "WRONG — this should refuse to plan."
      subject_patterns = ["repo:aztec-labs-eng/oxide:*"]
    }
  }
}
