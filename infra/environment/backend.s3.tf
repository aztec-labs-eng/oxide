terraform {
  backend "s3" {
    encrypt      = true
    use_lockfile = true
    kms_key_id   = "alias/oxide-infra-tfstate"
  }
}
