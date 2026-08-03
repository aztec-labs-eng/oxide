provider "aws" {
  region = var.region

  # Refuse to apply against the wrong account — a signing key created in the wrong
  # place is a live key nobody is watching.
  allowed_account_ids = [var.account_id]

  default_tags {
    tags = {
      Component = "oxide-signing-keys"
      Env       = var.env_name
      ManagedBy = "terraform"
    }
  }
}
