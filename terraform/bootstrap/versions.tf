terraform {
  required_version = ">= 1.5.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.40, < 7.0"
    }
  }
  # Backend block is left out of versions.tf so the first apply can use local
  # state. After the first apply succeeds, copy backend.s3.tf.disabled to
  # backend.s3.tf and run `terraform init -migrate-state` to move state into
  # the S3 bucket this same apply just created. See README.md.
}
