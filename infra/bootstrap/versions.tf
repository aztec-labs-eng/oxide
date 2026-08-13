terraform {
  # Local hand-applies and the bootstrap.yml plan workflow share one S3 state
  # file, and Terraform refuses to read state written by a CLI newer than its
  # own. Pin both to the same 1.14.x minor so neither writes state the other
  # can't read; bump this floor and TF_VERSION in bootstrap.yml together.
  required_version = ">= 1.14.0, < 1.15.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.40, < 7.0"
    }
  }

  # The backend lives in backend.s3.tf, always active — scripts/state-backend.sh creates the bucket
  # and its KMS key before the first apply, so there is no local-state phase. bucket/key/region are
  # passed with -backend-config, because a backend block cannot read variables. See README.md.
}
