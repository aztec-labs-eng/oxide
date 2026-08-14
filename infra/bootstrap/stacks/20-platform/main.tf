locals {
  app_kms_alias         = "alias/oxide-${var.deployment_env_name}"
  secrets_prefix        = "oxide/${var.deployment_env_name}"
  deploy_role_arn       = "arn:aws:iam::${var.account_id}:role/oxide-deploy"
  svc_host_name         = "svc-${var.deployment_env_name}"
  relayer_host_name     = "relayer-${var.deployment_env_name}"
  account_service_port  = 8082
  resolver_service_port = 8081
  repositories = {
    oxide-tee              = "Nitro EIF wrapper image. PCR0 appears in the tag suffix."
    oxide-tee-proxy        = "HTTP-to-VSOCK proxy bundle image."
    oxide-account-service  = "account-service image: bundler + paymaster + domain signer."
    oxide-resolver-service = "resolver-service image: ENS CCIP gateway + SIPA watcher."
    oxide-relayer          = "relayer image: SIPA deposit sweeper + tipped withdrawal processor."
    oxide-tee-router       = "TEE fleet identity router image."
    oxide-tee-registrar    = "TEE fleet registrar Lambda image."
  }
}

data "aws_kms_alias" "app" { name = local.app_kms_alias }
data "aws_vpc" "default" { default = true }

module "ecr" {
  source = "../../../modules/oxide-ecr"
  repositories = {
    for name, description in local.repositories : name => { description = description }
  }
  kms_key_arn  = data.aws_kms_alias.app.target_key_arn
  force_delete = var.ephemeral
}

module "deployment_env_manifest_bucket" {
  source               = "../../../modules/static-site"
  deployment_env_name  = var.deployment_env_name
  purpose              = "deployment-env-manifest"
  bucket_name          = "oxide-deployment-env-manifest-${var.deployment_env_name}"
  kms_key_arn          = data.aws_kms_alias.app.target_key_arn
  writer_role_arn      = local.deploy_role_arn
  spa_fallback         = false
  default_root_object  = ""
  allow_writer_delete  = false
  cors                 = true
  force_destroy_bucket = var.ephemeral
}

module "registration_ui" {
  source               = "../../../modules/static-site"
  deployment_env_name  = var.deployment_env_name
  purpose              = "registration-ui"
  bucket_name          = "oxide-registration-ui-${var.deployment_env_name}"
  kms_key_arn          = data.aws_kms_alias.app.target_key_arn
  writer_role_arn      = local.deploy_role_arn
  force_destroy_bucket = var.ephemeral
}

data "aws_iam_policy_document" "app_kms" {
  statement {
    sid       = "EnableIAMUserPermissions"
    actions   = ["kms:*"]
    resources = ["*"]
    principals {
      type        = "AWS"
      identifiers = ["arn:aws:iam::${var.account_id}:root"]
    }
  }
  statement {
    sid       = "AllowCloudFrontDecrypt"
    actions   = ["kms:Decrypt"]
    resources = ["*"]
    principals {
      type        = "Service"
      identifiers = ["cloudfront.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "AWS:SourceArn"
      values   = [module.registration_ui.cloudfront_distribution_arn, module.deployment_env_manifest_bucket.cloudfront_distribution_arn]
    }
  }
}

resource "aws_kms_key_policy" "app" {
  key_id = data.aws_kms_alias.app.target_key_id
  policy = data.aws_iam_policy_document.app_kms.json
}

module "secrets" {
  for_each = {
    portal-deployer-key           = "L1 deployer EOA private key. Populated out of band."
    l1-rpc-url                    = "Single-node L1 JSON-RPC endpoint. Populated out of band."
    etherscan-api-key             = "Etherscan V2 API key. Populated out of band."
    domain-owner-key              = "Account-service domain owner key. Populated out of band."
    pimlico-api-key               = "Optional Pimlico API key. Populated out of band."
    pimlico-sponsorship-policy-id = "Optional Pimlico sponsorship policy id."
    paymaster-signer-key          = "Account-service paymaster signer key."
    bundler-key                   = "Account-service bundler key."
    resolver-record-owner-key     = "Resolver record owner key."
    prover-node-url               = "Optional ProverNode RPC endpoint."
  }
  source                  = "../../../modules/secrets"
  name                    = "${local.secrets_prefix}/${each.key}"
  description             = each.value
  kms_key_arn             = data.aws_kms_alias.app.target_key_arn
  allowed_reader_arns     = [local.deploy_role_arn]
  recovery_window_in_days = var.ephemeral ? 0 : 30
}

resource "aws_eip" "svc_host" {
  domain = "vpc"
  tags   = { Name = "oxide-svc-${var.deployment_env_name}-host" }
}

module "service_host" {
  source                 = "../../../modules/service-host"
  name                   = local.svc_host_name
  key_name               = var.ec2_key_name
  instance_type          = var.svc_host_instance_type
  vpc_id                 = data.aws_vpc.default.id
  account_service_port   = local.account_service_port
  resolver_service_port  = local.resolver_service_port
  root_volume_kms_key_id = data.aws_kms_alias.app.target_key_arn
}

module "relayer_host" {
  source                 = "../../../modules/relayer-host"
  name                   = local.relayer_host_name
  key_name               = var.ec2_key_name
  vpc_id                 = data.aws_vpc.default.id
  root_volume_kms_key_id = data.aws_kms_alias.app.target_key_arn
}

module "shared_config" {
  source              = "../../../modules/ssm-params"
  deployment_env_name = var.deployment_env_name
  parameters = merge(
    {
      for name, repository in module.ecr.repository_urls : "shared/ecr/${name}-uri" => {
        description = "ECR repository URI for ${name}."
        value       = repository
      }
    },
    {
      "shared/deployment-env-manifest-bucket"        = { description = "Deployment manifest bucket.", value = module.deployment_env_manifest_bucket.bucket_id }
      "shared/deployment-env-manifest-cloudfront-id" = { description = "Deployment manifest distribution.", value = module.deployment_env_manifest_bucket.cloudfront_distribution_id }
      "shared/deployment-env-manifest-url"           = { description = "Deployment manifest URL.", value = "${trimsuffix(module.deployment_env_manifest_bucket.site_url, "/")}/${var.deployment_env_name}.json" }
      "shared/registration-ui-bucket"                = { description = "Registration UI bucket.", value = module.registration_ui.bucket_id }
      "shared/registration-ui-cloudfront-id"         = { description = "Registration UI distribution.", value = module.registration_ui.cloudfront_distribution_id }
      "shared/svc-host/launch-template-id"           = { description = "Service host launch template.", value = module.service_host.launch_template_id }
      "shared/svc-host/security-group-id"            = { description = "Service host security group.", value = module.service_host.security_group_id }
      "shared/svc-host/instance-profile-arn"         = { description = "Service host instance profile.", value = module.service_host.instance_profile_arn }
      "shared/svc-host/eip-allocation-id"            = { description = "Service host EIP allocation.", value = aws_eip.svc_host.id }
      "shared/relayer-host/launch-template-id"       = { description = "Relayer launch template.", value = module.relayer_host.launch_template_id }
      "shared/relayer-host/security-group-id"        = { description = "Relayer security group.", value = module.relayer_host.security_group_id }
      "shared/relayer-host/instance-profile-arn"     = { description = "Relayer instance profile.", value = module.relayer_host.instance_profile_arn }
      "shared/relayer-host/role-arn"                 = { description = "Relayer role.", value = module.relayer_host.host_role_arn }
      "shared/account-service-url"                   = { description = "Account-service URL.", value = "http://${aws_eip.svc_host.public_ip}:${local.account_service_port}" }
    }
  )
}

output "cloudfront_distribution_ids" {
  value = [module.deployment_env_manifest_bucket.cloudfront_distribution_id, module.registration_ui.cloudfront_distribution_id]
}
