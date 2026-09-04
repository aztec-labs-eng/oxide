provider "aws" {
  region = var.region

  # Refuse to apply against the wrong account (belt-and-braces with the
  # postcondition inside the oxide-account module).
  allowed_account_ids = [var.account_id]

  default_tags {
    tags = module.account.default_tags
  }
}

# Amazon Q Developer in chat applications does not expose its control-plane API in us-east-1. The channel
# configuration can still subscribe to the environment's us-east-1 SNS topic.
provider "aws" {
  alias  = "chat_notifications"
  region = "us-east-2"

  allowed_account_ids = [var.account_id]

  default_tags {
    tags = module.account.default_tags
  }
}
