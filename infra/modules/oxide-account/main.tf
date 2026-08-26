terraform {
  required_version = ">= 1.5.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.40, < 7.0"
    }
  }
}

data "aws_caller_identity" "current" {
  lifecycle {
    postcondition {
      condition     = self.account_id == var.account_id
      error_message = "Provider is assumed into account ${self.account_id} but module expects ${var.account_id}. Refusing to apply to the wrong account."
    }
  }
}

locals {
  default_tags = merge(
    {
      "oxide:env"        = var.env_name
      "oxide:managed-by" = "terraform"
      "oxide:repo"       = "aztec-labs-eng/oxide"
    },
    var.common_tags,
  )
}
