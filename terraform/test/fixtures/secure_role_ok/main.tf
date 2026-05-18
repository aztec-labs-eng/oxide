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

data "aws_iam_policy_document" "trust" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

module "role" {
  source            = "../../../modules/secure-role"
  name              = "fixture-ok"
  description       = "Fixture role for plan-only tests."
  trust_policy_json = data.aws_iam_policy_document.trust.json

  inline_policies = {
    "write-archive" = jsonencode({
      Version = "2012-10-17"
      Statement = [{
        Sid      = "WriteToArchive"
        Effect   = "Allow"
        Action   = ["s3:PutObject"]
        Resource = ["arn:aws:s3:::oxide-fixture/*"]
        Condition = {
          StringEquals = {
            "s3:x-amz-server-side-encryption" = "aws:kms"
          }
        }
      }]
    })
  }
}
