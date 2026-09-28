terraform {
  backend "s3" {
    bucket       = "oxidepoc-tfstate-dev"
    key          = "oxide/root/terraform.tfstate"
    region       = "eu-west-2"
    use_lockfile = true
    encrypt      = true
  }
}
