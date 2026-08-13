terraform {
  # Same 1.14.x floor as every other root: they share one state bucket, and state written by a newer
  # CLI is unreadable to an older one.
  required_version = ">= 1.14.0, < 1.15.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.40, < 7.0"
    }
  }
}
