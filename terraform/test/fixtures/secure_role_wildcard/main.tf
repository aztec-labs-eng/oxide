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

# Inline policy uses a wildcard action — module must refuse.
module "role" {
  source            = "../../../modules/secure-role"
  name              = "fixture-wildcard"
  description       = "Fixture role with a wildcard action; secure-role precondition rejects it."
  trust_policy_json = data.aws_iam_policy_document.trust.json

  inline_policies = {
    "too-permissive" = jsonencode({
      Version = "2012-10-17"
      Statement = [{
        Sid      = "AllTheS3"
        Effect   = "Allow"
        Action   = ["s3:*"]
        Resource = ["arn:aws:s3:::oxide-fixture/*"]
        Condition = {
          StringEquals = { "aws:PrincipalAccount" = "111122223333" }
        }
      }]
    })
  }
}
