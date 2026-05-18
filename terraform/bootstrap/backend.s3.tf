# Activated by renaming to `backend.s3.tf` AFTER the first apply succeeds and
# before running `terraform init -migrate-state`. See README.md.
#
# The bucket / table / KMS-key values below mirror locals/outputs from main.tf.
# If you change those defaults, update this block to match.

terraform {
  backend "s3" {
    bucket         = "oxide-tfstate-694559095512"
    key            = "oxide/bootstrap/terraform.tfstate"
    region         = "us-east-1"
    dynamodb_table = "oxide-tfstate-locks"
    encrypt        = true
    kms_key_id     = "alias/oxide-tfstate"
  }
}
