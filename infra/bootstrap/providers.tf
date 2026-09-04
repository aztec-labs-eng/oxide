provider "aws" {
  region = var.region

  # Refuse to apply against the wrong account (belt-and-braces with the
  # postcondition inside the oxide-account module).
  allowed_account_ids = [var.account_id]

  default_tags {
    tags = module.account.default_tags
  }
}

# Amazon Q Developer in chat applications exposes its control-plane API in us-east-2. Keep this provider
# available because the dev state contains the Slack channel configuration that uses it.
provider "aws" {
  alias  = "chat_notifications"
  region = "us-east-2"

  allowed_account_ids = [var.account_id]

  default_tags {
    tags = module.account.default_tags
  }
}
