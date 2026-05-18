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

module "params" {
  source = "../../../modules/ssm-params"
  env    = "fixture"

  parameters = {
    "l1/chain-id" = {
      description = "L1 chain ID."
      value       = "11155111"
    }
    "l1/rpc-url" = {
      description = "L1 RPC endpoint."
      value       = "https://example.com/rpc"
    }
    "l2/aztec-version" = {
      description = "Aztec testnet bundle version."
      value       = "4.3.0-nightly.20260513"
      tier        = "Advanced"
    }
  }

  tags = { "oxide:env" = "fixture" }
}
