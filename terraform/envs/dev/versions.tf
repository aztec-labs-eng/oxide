terraform {
  required_version = ">= 1.5.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.40, < 7.0"
    }
  }

  backend "s3" {
    bucket         = "oxide-tfstate-694559095512"
    key            = "oxide/dev/terraform.tfstate"
    region         = "us-east-1"
    dynamodb_table = "oxide-tfstate-locks"
    encrypt        = true
    kms_key_id     = "alias/oxide-tfstate"
  }
}
