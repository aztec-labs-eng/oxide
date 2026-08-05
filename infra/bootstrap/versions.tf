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
    # kms-signing-key derives each key's Ethereum address by shelling out. It runs on every plan
    # once a key exists, so the planning principal needs kms:GetPublicKey and the runner needs
    # `cast` or `python3`.
    external = {
      source  = "hashicorp/external"
      version = ">= 2.3"
    }
  }

  # Backend is intentionally omitted here. The first apply runs against LOCAL
  # state because the S3 backend bucket does not exist yet — this same root
  # creates it. After the first apply:
  #   mv backend.s3.tf.disabled backend.s3.tf
  #   terraform init -migrate-state
  # to move state into the bucket. See README.md.
}
