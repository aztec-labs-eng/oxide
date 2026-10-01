terraform {
  # bucket and region come from infra/root/scripts/root_terraform.sh as -backend-config values.
  backend "s3" {
    key          = "oxide/root/terraform.tfstate"
    use_lockfile = true
    encrypt      = true
  }
}
