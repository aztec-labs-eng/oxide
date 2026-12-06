# Delegated from oxide.zk.money in the oxide production account. Delegates nothing further —
# per-version <version>.staging.oxide.zk.money records are created at deploy time, not here.

data "aws_caller_identity" "current" {}

resource "aws_route53_zone" "oxide_zkmoney_staging" {
  name    = var.domain_name
  comment = "staging.oxide.zk.money — managed by terraform (aws/accounts/staging)"
}
