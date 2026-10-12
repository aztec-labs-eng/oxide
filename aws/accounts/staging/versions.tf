terraform {
  # use_lockfile (S3 conditional writes, no DynamoDB table) needs 1.10 or newer.
  required_version = ">= 1.10"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.40, < 7.0"
    }
  }

  backend "s3" {
    bucket       = "oxide-tfstate-469938015483"
    key          = "aws/core/terraform.tfstate"
    region       = "us-east-1"
    encrypt      = true
    use_lockfile = true
  }
}
