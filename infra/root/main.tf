data "aws_caller_identity" "current" {}

data "aws_route53_zone" "dev" {
  zone_id = var.parent_zone_id
}

resource "terraform_data" "target_guard" {
  input = {
    account_id = data.aws_caller_identity.current.account_id
    zone_name  = data.aws_route53_zone.dev.name
  }

  lifecycle {
    precondition {
      condition     = data.aws_caller_identity.current.account_id == var.expected_account_id
      error_message = "AWS credentials point at the wrong account."
    }
    precondition {
      condition     = trimsuffix(data.aws_route53_zone.dev.name, ".") == "dev.zk.money"
      error_message = "The selected hosted zone is not dev.zk.money."
    }
  }
}

locals {
  state_bucket_names = {
    resolver = "oxidepoc-resolver-tfstate-dev-${var.expected_account_id}"
    relayer  = "oxidepoc-relayer-tfstate-dev-${var.expected_account_id}"
    tee      = "oxidepoc-tee-tfstate-dev-${var.expected_account_id}"
  }

  bucket_names = merge(local.state_bucket_names, {
    etherplan = "oxidepoc-etherplan-dev-${var.expected_account_id}"
    releases  = "oxidepoc-releases-dev-${var.expected_account_id}"
  })
}
