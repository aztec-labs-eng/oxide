provider "aws" {
  region = local.region

  allowed_account_ids = [local.account_id]

  default_tags {
    tags = merge(module.account.default_tags, { "oxide:version" = var.version_name })
  }
}
