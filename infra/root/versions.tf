terraform {
  required_version = ">= 1.10.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}

provider "aws" {
  region              = var.aws_region
  allowed_account_ids = [var.expected_account_id]

  default_tags {
    tags = {
      Project     = "oxidepoc"
      Environment = "dev"
      ManagedBy   = "terraform"
      Stack       = "root"
    }
  }
}

provider "aws" {
  alias               = "use1"
  region              = "us-east-1"
  allowed_account_ids = [var.expected_account_id]

  default_tags {
    tags = {
      Project     = "oxidepoc"
      Environment = "dev"
      ManagedBy   = "terraform"
      Stack       = "root"
    }
  }
}
