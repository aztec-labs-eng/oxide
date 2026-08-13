# Account and region come from infra/envs.json, like every other root; this one is told only which
# env it is provisioning keys for.
locals {
  env_config = jsondecode(file("${path.module}/../envs.json"))[var.deployment_env_name]
  account_id = local.env_config.account_id
  region     = local.env_config.region
}

module "account" {
  source              = "../modules/oxide-account"
  account_id          = local.account_id
  deployment_env_name = var.deployment_env_name
}

# The account's GitHub OIDC provider, so a key can grant a workflow signing access. Account-level
# provisioning owned outside oxide-infra — read here, never created, and the plan fails if absent.
data "aws_iam_openid_connect_provider" "github" {
  url = "https://token.actions.githubusercontent.com"
}

locals {
  oidc_provider_arn = data.aws_iam_openid_connect_provider.github.arn
}
