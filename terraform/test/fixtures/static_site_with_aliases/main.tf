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

# Verifies aliases + ACM cert path is accepted (precondition does NOT fire).
module "site" {
  source              = "../../../modules/static-site"
  env                 = "fixture"
  purpose             = "predicate-docs"
  bucket_name         = "oxide-predicate-docs-fixture"
  kms_key_arn         = "arn:aws:kms:us-east-1:111122223333:key/00000000-0000-0000-0000-000000000000"
  writer_role_arn     = "arn:aws:iam::111122223333:role/oxide-cd-fixture"
  aliases             = ["predicate.dev.example.com"]
  acm_certificate_arn = "arn:aws:acm:us-east-1:111122223333:certificate/00000000-0000-0000-0000-000000000000"
  spa_fallback        = false
}
