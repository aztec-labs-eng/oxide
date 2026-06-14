provider "aws" {
  region = var.region

  # Refuse to apply against the wrong account (belt-and-braces with the
  # postcondition inside the oxide-account module).
  allowed_account_ids = [var.account_id]

  default_tags {
    tags = module.account.default_tags
  }
}
