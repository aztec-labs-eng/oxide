locals {
  prefix = "/oxide/${var.deployment_env_name}/shared"
  ecr_names = toset([
    "oxide-tee", "oxide-tee-proxy", "oxide-account-service", "oxide-resolver-service",
    "oxide-relayer", "oxide-tee-router", "oxide-tee-registrar",
  ])
}

data "aws_kms_alias" "app" { name = "alias/oxide-${var.deployment_env_name}" }
data "aws_iam_role" "deploy" { name = "oxide-deploy" }
data "aws_ssm_parameter" "manifest_cf" { name = "${local.prefix}/deployment-env-manifest-cloudfront-id" }
data "aws_ssm_parameter" "registration_cf" { name = "${local.prefix}/registration-ui-cloudfront-id" }
data "aws_ssm_parameter" "service_lt" { name = "${local.prefix}/svc-host/launch-template-id" }
data "aws_ssm_parameter" "relayer_lt" { name = "${local.prefix}/relayer-host/launch-template-id" }
data "aws_ssm_parameter" "fleet_bucket" { name = "${local.prefix}/fleet/eif-bucket" }
data "aws_ssm_parameter" "router_task_role" { name = "${local.prefix}/fleet/router-task-role-arn" }
data "aws_ssm_parameter" "router_execution_role" { name = "${local.prefix}/fleet/router-execution-role-arn" }
data "aws_ssm_parameter" "registrar_role" { name = "${local.prefix}/fleet/registrar-role-arn" }
data "aws_ssm_parameter" "resolver_execution_role" { name = "${local.prefix}/resolver-gateway/execution-role-arn" }

module "deploy_access" {
  source                  = "../../../modules/deploy-role"
  role_name               = data.aws_iam_role.deploy.name
  account_id              = var.account_id
  region                  = var.region
  ssm_path_prefix         = "/oxide/${var.deployment_env_name}"
  secrets_name_prefix     = "oxide/${var.deployment_env_name}"
  ecr_repository_arns     = [for name in local.ecr_names : "arn:aws:ecr:${var.region}:${var.account_id}:repository/${name}"]
  manifest_bucket_arn     = "arn:aws:s3:::oxide-deployment-env-manifest-${var.deployment_env_name}"
  static_site_bucket_arns = ["arn:aws:s3:::oxide-registration-ui-${var.deployment_env_name}"]
  cloudfront_distribution_arns = [
    "arn:aws:cloudfront::${var.account_id}:distribution/${data.aws_ssm_parameter.manifest_cf.value}",
    "arn:aws:cloudfront::${var.account_id}:distribution/${data.aws_ssm_parameter.registration_cf.value}",
  ]
  host_role_arn                       = "arn:aws:iam::${var.account_id}:role/oxide-tee-${var.deployment_env_name}-host"
  service_host_role_arn               = "arn:aws:iam::${var.account_id}:role/oxide-svc-${var.deployment_env_name}-host"
  service_launch_template_arn         = "arn:aws:ec2:${var.region}:${var.account_id}:launch-template/${data.aws_ssm_parameter.service_lt.value}"
  relayer_host_role_arn               = "arn:aws:iam::${var.account_id}:role/oxide-relayer-${var.deployment_env_name}-host"
  relayer_launch_template_arn         = "arn:aws:ec2:${var.region}:${var.account_id}:launch-template/${data.aws_ssm_parameter.relayer_lt.value}"
  fleet_enabled                       = true
  fleet_bucket_arn                    = "arn:aws:s3:::${data.aws_ssm_parameter.fleet_bucket.value}"
  router_task_role_arn                = data.aws_ssm_parameter.router_task_role.value
  router_execution_role_arn           = data.aws_ssm_parameter.router_execution_role.value
  registrar_role_arn                  = data.aws_ssm_parameter.registrar_role.value
  resolver_gateway_execution_role_arn = data.aws_ssm_parameter.resolver_execution_role.value
  kms_key_arn                         = data.aws_kms_alias.app.target_key_arn
}
