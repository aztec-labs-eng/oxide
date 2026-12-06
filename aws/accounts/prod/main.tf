# Delegated from the zk.money apex, which the obsidion-wallet prod account owns. Per-version
# <version>.oxide.zk.money records are created at deploy time, not here.

data "aws_caller_identity" "current" {}

resource "aws_route53_zone" "oxide_zkmoney" {
  name    = var.domain_name
  comment = "oxide.zk.money — managed by terraform (aws/accounts/prod)"
}
