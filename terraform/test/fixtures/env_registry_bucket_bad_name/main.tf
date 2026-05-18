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

# Bucket name doesn't follow the oxide-env-registry-<env> convention —
# module must refuse so OPA whitelist coverage stays meaningful.
module "env_registry" {
  source          = "../../../modules/env-registry-bucket"
  env             = "fixture"
  bucket_name     = "some-other-bucket"
  kms_key_arn     = "arn:aws:kms:us-east-1:111122223333:key/00000000-0000-0000-0000-000000000000"
  writer_role_arn = "arn:aws:iam::111122223333:role/oxide-cd-fixture"
}
