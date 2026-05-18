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

# Inline policy has no Condition block — module must refuse.
module "role" {
  source            = "../../../modules/secure-role"
  name              = "fixture-no-cond"
  description       = "Fixture role with no Condition block; secure-role precondition rejects it."
  trust_policy_json = data.aws_iam_policy_document.trust.json

  inline_policies = {
    "no-condition" = jsonencode({
      Version = "2012-10-17"
      Statement = [{
        Sid      = "PutOnly"
        Effect   = "Allow"
        Action   = ["s3:PutObject"]
        Resource = ["arn:aws:s3:::oxide-fixture/specific.json"]
      }]
    })
  }
}
