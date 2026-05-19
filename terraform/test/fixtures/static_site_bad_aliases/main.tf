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

# aliases without ACM cert — module precondition must refuse.
module "site" {
  source          = "../../../modules/static-site"
  env             = "fixture"
  purpose         = "registration-ui"
  bucket_name     = "oxide-registration-ui-fixture"
  kms_key_arn     = "arn:aws:kms:us-east-1:111122223333:key/00000000-0000-0000-0000-000000000000"
  writer_role_arn = "arn:aws:iam::111122223333:role/oxide-cd-fixture"
  aliases         = ["register.example.com"]
}
