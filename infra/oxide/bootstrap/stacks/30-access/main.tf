locals {
  prefix = "/oxide/${var.env_name}/shared"

  # The four SSM spaces the protocol owns. `/oxide/<env>` is deliberately not one of them: it also
  # covers `/oxide/<env>/resolver/*` and `/oxide/<env>/relayer/*`, and granting it would leave three
  # deploy roles that are nominally separate and actually identical.
  ssm_prefixes = [
    "/oxide/${var.env_name}/l1",
    "/oxide/${var.env_name}/shared",
    "/oxide/${var.env_name}/versions",
    "/oxide/${var.env_name}/keys",
  ]

  # Named, not a prefix: the protocol's secrets are direct children of `oxide/<env>/`, so a prefix
  # over them also covers the resolver's `oxide/<env>/resolver/*`.
  secret_names = [
    "oxide/${var.env_name}/portal-deployer-key",
    "oxide/${var.env_name}/l1-rpc-url",
    "oxide/${var.env_name}/etherscan-api-key",
    "oxide/${var.env_name}/prover-node-url",
    "oxide/${var.env_name}/tee-registrar-key",
  ]

  ecr_names = toset([
    "oxide-tee", "oxide-tee-proxy", "oxide-tee-router", "oxide-tee-registrar",
  ])
}

data "aws_kms_alias" "oxide" { name = "alias/oxide-${var.env_name}" }
data "aws_iam_role" "deploy" { name = "oxide-deploy" }
data "aws_ssm_parameter" "manifest_cf" { name = "${local.prefix}/env-manifest-cloudfront-id" }
data "aws_ssm_parameter" "fleet_bucket" { name = "${local.prefix}/fleet/eif-bucket" }
data "aws_ssm_parameter" "router_task_role" { name = "${local.prefix}/fleet/router-task-role-arn" }
data "aws_ssm_parameter" "router_execution_role" { name = "${local.prefix}/fleet/router-execution-role-arn" }
data "aws_ssm_parameter" "registrar_role" { name = "${local.prefix}/fleet/registrar-role-arn" }
data "aws_ssm_parameter" "fleet_domain" { name = "${local.prefix}/fleet/domain-name" }

# Looked up rather than recorded, for the same reason the version root does it: a zone id copied into a
# parameter cannot tell you the zone is gone. Gated on the apex, since a lookup that finds nothing fails.
data "aws_route53_zone" "fleet" {
  count        = data.aws_ssm_parameter.fleet_domain.value == "" ? 0 : 1
  name         = data.aws_ssm_parameter.fleet_domain.value
  private_zone = false
}

module "deploy_access" {
  source                       = "../../../../modules/deploy-role"
  role_name                    = data.aws_iam_role.deploy.name
  account_id                   = local.account_id
  region                       = local.region
  ssm_path_prefixes            = local.ssm_prefixes
  secret_names                 = local.secret_names
  ecr_repository_arns          = [for name in local.ecr_names : "arn:aws:ecr:${local.region}:${local.account_id}:repository/${name}"]
  manifest_bucket_arn          = "arn:aws:s3:::oxide-env-manifest-${var.env_name}-${local.account_id}"
  cloudfront_distribution_arns = ["arn:aws:cloudfront::${local.account_id}:distribution/${data.aws_ssm_parameter.manifest_cf.value}"]

  # The one handle the protocol takes from the resolver: the AccountRegistry a version's Pool binds
  # to. It is read, never written — `oxide resolver contracts` deploys the registry and records it.
  readonly_ssm_parameter_arns = [
    "arn:aws:ssm:${local.region}:${local.account_id}:parameter/oxide/${var.env_name}/resolver/account-registry",
  ]

  host_role_arn    = "arn:aws:iam::${local.account_id}:role/oxide-tee-${var.env_name}-host"
  fleet_bucket_arn = "arn:aws:s3:::${data.aws_ssm_parameter.fleet_bucket.value}"
  # Empty where the env declares no apex, which leaves the record-writing statement out of the policy.
  fleet_route53_zone_arn    = length(data.aws_route53_zone.fleet) == 0 ? "" : data.aws_route53_zone.fleet[0].arn
  router_task_role_arn      = data.aws_ssm_parameter.router_task_role.value
  router_execution_role_arn = data.aws_ssm_parameter.router_execution_role.value
  registrar_role_arn        = data.aws_ssm_parameter.registrar_role.value
  kms_key_arn               = data.aws_kms_alias.oxide.target_key_arn

  # The deploy applies the per-version roots, whose state shares this account's backend bucket with
  # the other two trees and with the hand-applied bootstrap, so the prefix is what keeps it off
  # theirs.
  state_bucket_arn = "arn:aws:s3:::oxide-infra-tfstate-${local.account_id}"
  state_key_prefix = "oxide-infra/${var.env_name}/versions"
}
