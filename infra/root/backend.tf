terraform {
  # The wrapper selects the bucket, region, and environment-specific key.
  # This default preserves the existing dev state key.
  backend "s3" {
    key          = "oxide/root/terraform.tfstate"
    use_lockfile = true
    encrypt      = true
  }
}
