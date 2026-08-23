locals {
  secrets_prefix       = "oxide/${var.env_name}/resolver"
  ssm_prefix           = "/oxide/${var.env_name}/resolver"
  resolve_time_worst_s = 5

  svc_host_name         = "svc-${var.env_name}"
  account_service_port  = 8082
  resolver_service_port = 8081

  # The resolver's own operator key pair, created by terraform-stack.sh at this stack's apply
  # boundary. The protocol's `oxide-tee-<env>` pair stays with the protocol's hosts.
  ec2_key_name = "oxide-resolver-${var.env_name}"

  # The resolver's own deploy role, created by `00-core`. Its grants are `30-access`'s.
  deploy_role_arn = "arn:aws:iam::${local.account_id}:role/oxide-resolver-deploy"

  # Every secret the resolver owns. The three the gateway reads at runtime are granted to its
  # execution role by ARN, which is why the slots are created here rather than beside the stores
  # that fill two of them.
  secrets = {
    domain-owner                  = "AccountRegistry domainOwner address, on envs whose owner is external. NOT secret — it is here because it is a seeded input; the deployed value is published at the SSM domain-owner param."
    domain-owner-key              = "Account-service domain owner key, on envs that hold their own. Populated out of band."
    pimlico-api-key               = "Optional Pimlico API key. Populated out of band."
    pimlico-sponsorship-policy-id = "Optional Pimlico sponsorship policy id."
    paymaster-signer-key          = "Account-service paymaster signer key."
    bundler-key                   = "Account-service bundler key."
    record-owner-key              = "Resolver record owner key."
    circuit-key                   = "Resolver circuit private key. Populated out of band."
    account-factory               = "OxideAccountFactory address, on envs whose factory is external. NOT secret — ClaimFPC binds the factory, so the FPC beneficiary cannot be derived without it."
    claim-fpc-class-id            = "zkmoney's claim_fpc contract class id. NOT secret — half the FPC beneficiary's address preimage."
    claim-fpc-password-hash       = "Poseidon2 hash of zkmoney's ClaimFPC configure password. Secret: an offline target against a 31-byte ASCII input."
    claim-fpc-salt                = "zkmoney's CLAIM_FPC_SALT. NOT secret — clearing it hands the salt to oxide's own derivation."
  }
}

data "aws_kms_alias" "resolver" { name = "alias/oxide-resolver-${var.env_name}" }
data "aws_ssm_parameter" "vpc_id" { name = "${local.ssm_prefix}/vpc-id" }
data "aws_ssm_parameter" "private_subnet_ids" { name = "${local.ssm_prefix}/private-subnet-ids" }
data "aws_ssm_parameter" "public_subnet_ids" { name = "${local.ssm_prefix}/public-subnet-ids" }

module "secrets" {
  for_each                = local.secrets
  source                  = "../../../../modules/secrets"
  name                    = "${local.secrets_prefix}/${each.key}"
  description             = each.value
  kms_key_arn             = data.aws_kms_alias.resolver.target_key_arn
  allowed_reader_arns     = [local.deploy_role_arn]
  recovery_window_in_days = var.ephemeral ? 0 : 30
}

# The two store URLs. The stores themselves live in the data stack, which writes the values into
# these slots; the slots are here because the gateway's execution role is granted on their ARNs.
resource "aws_secretsmanager_secret" "resolver_db_url" {
  name                    = "${local.secrets_prefix}/db-url"
  description             = "Postgres URL for the resolver store."
  kms_key_id              = data.aws_kms_alias.resolver.target_key_arn
  recovery_window_in_days = var.ephemeral ? 0 : 7
}

resource "aws_secretsmanager_secret" "resolver_redis_url" {
  name                    = "${local.secrets_prefix}/redis-url"
  description             = "Redis URL for the resolver rate limiter."
  kms_key_id              = data.aws_kms_alias.resolver.target_key_arn
  recovery_window_in_days = var.ephemeral ? 0 : 7
}

resource "aws_sns_topic" "alarms" {
  name = "oxide-resolver-alarms-${var.env_name}"
}

data "aws_iam_policy_document" "alarms" {
  statement {
    sid       = "AllowAlarmsPublish"
    effect    = "Allow"
    actions   = ["SNS:Publish"]
    resources = [aws_sns_topic.alarms.arn]
    principals {
      type        = "Service"
      identifiers = ["cloudwatch.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [local.account_id]
    }
  }
}

resource "aws_sns_topic_policy" "alarms" {
  arn    = aws_sns_topic.alarms.arn
  policy = data.aws_iam_policy_document.alarms.json
}

module "resolver_gateway" {
  source                = "../../../../modules/resolver-gateway"
  name                  = "resolver-gateway-${var.env_name}"
  deployment_env_name   = var.env_name
  account_id            = local.account_id
  region                = local.region
  vpc_id                = data.aws_ssm_parameter.vpc_id.value
  kms_key_arn           = data.aws_kms_alias.resolver.target_key_arn
  runtime_secret_arns   = [module.secrets["circuit-key"].arn, aws_secretsmanager_secret.resolver_db_url.arn, aws_secretsmanager_secret.resolver_redis_url.arn]
  alarm_sns_topic_arn   = aws_sns_topic.alarms.arn
  throttle_rate         = var.resolver_api_throttle_rate
  throttle_burst        = var.resolver_api_throttle_burst
  geo_blocked_countries = var.geo_blocked_countries
}

# The singleton half of the resolver, and account-service beside it. The elastic half above is a
# Lambda fleet; both run the same image and share the stores in `20-data`, which admits this host's
# security group directly now that it is in the resolver VPC.
resource "aws_eip" "svc_host" {
  domain = "vpc"
  tags   = { Name = "oxide-svc-${var.env_name}-host" }
}

module "service_host" {
  source                 = "../../../../modules/service-host"
  name                   = local.svc_host_name
  deployment_env_name    = var.env_name
  key_name               = local.ec2_key_name
  instance_type          = var.svc_host_instance_type
  vpc_id                 = data.aws_ssm_parameter.vpc_id.value
  subnet_id              = split(",", data.aws_ssm_parameter.public_subnet_ids.value)[0]
  account_service_port   = local.account_service_port
  resolver_service_port  = local.resolver_service_port
  root_volume_kms_key_id = data.aws_kms_alias.resolver.target_key_arn
}

module "registration_ui" {
  source               = "../../../../modules/static-site"
  env_name             = var.env_name
  purpose              = "registration-ui"
  bucket_name          = "oxide-registration-ui-${var.env_name}-${local.account_id}"
  kms_key_arn          = data.aws_kms_alias.resolver.target_key_arn
  writer_role_arn      = local.deploy_role_arn
  force_destroy_bucket = var.ephemeral
}

# The throttle and the reserved concurrency must stay in one root: the concurrency is only ever read
# back from the parameter this stack writes, so splitting them stops this check covering anything.
check "resolver_throttle_fits_concurrency" {
  assert {
    condition     = (var.resolver_api_throttle_rate * local.resolve_time_worst_s + var.resolver_api_throttle_burst) <= var.resolver_gateway_reserved_concurrency
    error_message = "Resolver throttle exceeds reserved concurrency."
  }
}

module "shared_config" {
  source   = "../../../../modules/ssm-params"
  env_name = var.env_name
  parameters = {
    "resolver/service-url"                   = { description = "Public resolver URL.", value = module.resolver_gateway.api_endpoint }
    "resolver/gateway/api-endpoint-url"      = { description = "Resolver API origin.", value = module.resolver_gateway.api_origin_endpoint }
    "resolver/gateway/api-execution-arn"     = { description = "Resolver API execution ARN.", value = module.resolver_gateway.api_execution_arn }
    "resolver/gateway/function-name"         = { description = "Resolver Lambda function name.", value = module.resolver_gateway.function_name }
    "resolver/gateway/execution-role-arn"    = { description = "Resolver execution role.", value = module.resolver_gateway.execution_role_arn }
    "resolver/gateway/security-group-id"     = { description = "Resolver gateway security group.", value = module.resolver_gateway.security_group_id }
    "resolver/gateway/subnet-ids"            = { description = "Resolver private subnets.", value = data.aws_ssm_parameter.private_subnet_ids.value }
    "resolver/gateway/reserved-concurrency"  = { description = "Resolver reserved concurrency.", value = tostring(var.resolver_gateway_reserved_concurrency) }
    "resolver/registration-ui-bucket"        = { description = "Registration UI bucket.", value = module.registration_ui.bucket_id }
    "resolver/registration-ui-cloudfront-id" = { description = "Registration UI distribution.", value = module.registration_ui.cloudfront_distribution_id }
    "resolver/svc-host/launch-template-id"   = { description = "Service host launch template.", value = module.service_host.launch_template_id }
    "resolver/svc-host/security-group-id"    = { description = "Service host security group.", value = module.service_host.security_group_id }
    "resolver/svc-host/instance-profile-arn" = { description = "Service host instance profile.", value = module.service_host.instance_profile_arn }
    "resolver/svc-host/role-arn"             = { description = "Service host role.", value = module.service_host.host_role_arn }
    "resolver/svc-host/eip-allocation-id"    = { description = "Service host EIP allocation.", value = aws_eip.svc_host.id }
    "resolver/account-service-url"           = { description = "Account-service URL.", value = "http://${aws_eip.svc_host.public_ip}:${local.account_service_port}" }
    "resolver/alarms-topic-arn"              = { description = "App-layer alarm topic.", value = aws_sns_topic.alarms.arn }
    "resolver/db-url-secret-arn"             = { description = "Resolver DB URL secret.", value = aws_secretsmanager_secret.resolver_db_url.arn }
    "resolver/redis-url-secret-arn"          = { description = "Resolver Redis URL secret.", value = aws_secretsmanager_secret.resolver_redis_url.arn }
  }
}

output "cloudfront_distribution_ids" {
  value = [module.registration_ui.cloudfront_distribution_id]
}
