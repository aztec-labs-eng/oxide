provider "aws" {
  allowed_account_ids = [var.account_id]

  default_tags {
    tags = {
      "oxide:deployment-env" = var.deployment_env
      "oxide:version"        = var.version_name
    }
  }
}
