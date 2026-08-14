locals {
  name_prefix          = "resolver-${var.deployment_env_name}"
  secrets_prefix       = "oxide/${var.deployment_env_name}"
  deploy_role_arn      = "arn:aws:iam::${var.account_id}:role/oxide-deploy"
  resolve_time_worst_s = 5
}

data "aws_kms_alias" "app" { name = "alias/oxide-${var.deployment_env_name}" }
data "aws_vpc" "default" { default = true }

module "resolver_circuit_key" {
  source                  = "../../../modules/secrets"
  name                    = "${local.secrets_prefix}/resolver-circuit-key"
  description             = "Resolver circuit private key. Populated out of band."
  kms_key_arn             = data.aws_kms_alias.app.target_key_arn
  allowed_reader_arns     = [local.deploy_role_arn]
  recovery_window_in_days = var.ephemeral ? 0 : 30
}

module "resolver_vpc" {
  source     = "../../../modules/vpc"
  name       = local.name_prefix
  cidr_block = var.vpc_cidr
}

resource "aws_vpc_peering_connection" "resolver" {
  vpc_id      = module.resolver_vpc.vpc_id
  peer_vpc_id = data.aws_vpc.default.id
  auto_accept = true
  requester { allow_remote_vpc_dns_resolution = true }
  accepter { allow_remote_vpc_dns_resolution = true }
  tags = { Name = "oxide-${local.name_prefix}-to-default" }
}

resource "aws_route" "resolver_to_default" {
  route_table_id            = module.resolver_vpc.private_route_table_id
  destination_cidr_block    = data.aws_vpc.default.cidr_block
  vpc_peering_connection_id = aws_vpc_peering_connection.resolver.id
}

resource "aws_route" "default_to_resolver" {
  route_table_id            = data.aws_vpc.default.main_route_table_id
  destination_cidr_block    = module.resolver_vpc.cidr_block
  vpc_peering_connection_id = aws_vpc_peering_connection.resolver.id
}

resource "aws_secretsmanager_secret" "resolver_db_url" {
  name                    = "${local.secrets_prefix}/resolver-db-url"
  description             = "Postgres URL for the resolver store."
  kms_key_id              = data.aws_kms_alias.app.target_key_arn
  recovery_window_in_days = var.ephemeral ? 0 : 7
}

resource "aws_secretsmanager_secret" "resolver_redis_url" {
  name                    = "${local.secrets_prefix}/resolver-redis-url"
  description             = "Redis URL for the resolver rate limiter."
  kms_key_id              = data.aws_kms_alias.app.target_key_arn
  recovery_window_in_days = var.ephemeral ? 0 : 7
}

resource "aws_sns_topic" "resolver_budget" {
  name = "oxide-resolver-budget-${var.deployment_env_name}"
}

resource "aws_sns_topic_subscription" "resolver_budget_email" {
  count     = var.budget_alert_email == "" ? 0 : 1
  topic_arn = aws_sns_topic.resolver_budget.arn
  protocol  = "email"
  endpoint  = var.budget_alert_email
}

data "aws_iam_policy_document" "resolver_budget_topic" {
  statement {
    sid       = "AllowBudgetsAndAlarmsPublish"
    effect    = "Allow"
    actions   = ["SNS:Publish"]
    resources = [aws_sns_topic.resolver_budget.arn]
    principals {
      type        = "Service"
      identifiers = ["budgets.amazonaws.com", "cloudwatch.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [var.account_id]
    }
  }
}

resource "aws_sns_topic_policy" "resolver_budget" {
  arn    = aws_sns_topic.resolver_budget.arn
  policy = data.aws_iam_policy_document.resolver_budget_topic.json
}

resource "aws_budgets_budget" "resolver" {
  name         = "oxide-${var.deployment_env_name}-monthly"
  budget_type  = "COST"
  limit_amount = tostring(var.budget_limit_usd)
  limit_unit   = "USD"
  time_unit    = "MONTHLY"
  notification {
    comparison_operator       = "GREATER_THAN"
    threshold                 = 100
    threshold_type            = "PERCENTAGE"
    notification_type         = "ACTUAL"
    subscriber_sns_topic_arns = [aws_sns_topic.resolver_budget.arn]
  }
  notification {
    comparison_operator       = "GREATER_THAN"
    threshold                 = 80
    threshold_type            = "PERCENTAGE"
    notification_type         = "FORECASTED"
    subscriber_sns_topic_arns = [aws_sns_topic.resolver_budget.arn]
  }
  depends_on = [aws_sns_topic_policy.resolver_budget]
}

module "resolver_gateway" {
  source                = "../../../modules/resolver-gateway"
  name                  = "resolver-gateway-${var.deployment_env_name}"
  account_id            = var.account_id
  region                = var.region
  vpc_id                = module.resolver_vpc.vpc_id
  kms_key_arn           = data.aws_kms_alias.app.target_key_arn
  runtime_secret_arns   = [module.resolver_circuit_key.arn, aws_secretsmanager_secret.resolver_db_url.arn, aws_secretsmanager_secret.resolver_redis_url.arn]
  alarm_sns_topic_arn   = aws_sns_topic.resolver_budget.arn
  throttle_rate         = var.resolver_api_throttle_rate
  throttle_burst        = var.resolver_api_throttle_burst
  geo_blocked_countries = var.geo_blocked_countries
}

module "resolver_db" {
  source                    = "../../../modules/resolver-db"
  name                      = "resolver-db-${var.deployment_env_name}"
  region                    = var.region
  vpc_id                    = module.resolver_vpc.vpc_id
  private_subnet_ids        = module.resolver_vpc.private_subnet_ids
  gateway_security_group_id = module.resolver_gateway.security_group_id
  peer_cidr_block           = data.aws_vpc.default.cidr_block
  kms_key_arn               = data.aws_kms_alias.app.target_key_arn
  credential_secret_name    = "${local.secrets_prefix}/resolver-db-master"
  ephemeral                 = var.ephemeral
}

module "resolver_cache" {
  source                    = "../../../modules/resolver-cache"
  name                      = "resolver-cache-${var.deployment_env_name}"
  vpc_id                    = module.resolver_vpc.vpc_id
  private_subnet_ids        = module.resolver_vpc.private_subnet_ids
  gateway_security_group_id = module.resolver_gateway.security_group_id
}

locals {
  resolver_db_url    = format("postgres://%s:%s@%s:5432/%s", module.resolver_db.master_username, urlencode(module.resolver_db.master_password), module.resolver_db.proxy_endpoint, module.resolver_db.database_name)
  resolver_redis_url = format("rediss://:%s@%s:%d", urlencode(module.resolver_cache.auth_token), module.resolver_cache.endpoint, module.resolver_cache.port)
}

resource "aws_secretsmanager_secret_version" "resolver_db_url" {
  secret_id                = aws_secretsmanager_secret.resolver_db_url.id
  secret_string_wo         = local.resolver_db_url
  secret_string_wo_version = parseint(substr(sha256(local.resolver_db_url), 0, 8), 16)
}

resource "aws_secretsmanager_secret_version" "resolver_redis_url" {
  secret_id                = aws_secretsmanager_secret.resolver_redis_url.id
  secret_string_wo         = local.resolver_redis_url
  secret_string_wo_version = parseint(substr(sha256(local.resolver_redis_url), 0, 8), 16)
}

check "resolver_throttle_fits_concurrency" {
  assert {
    condition     = (var.resolver_api_throttle_rate * local.resolve_time_worst_s + var.resolver_api_throttle_burst) <= var.resolver_gateway_reserved_concurrency
    error_message = "Resolver throttle exceeds reserved concurrency."
  }
}

module "shared_config" {
  source              = "../../../modules/ssm-params"
  deployment_env_name = var.deployment_env_name
  parameters = {
    "shared/resolver-service-url"                  = { description = "Public resolver URL.", value = module.resolver_gateway.api_endpoint }
    "shared/resolver-gateway/api-endpoint-url"     = { description = "Resolver API origin.", value = module.resolver_gateway.api_origin_endpoint }
    "shared/resolver-gateway/api-execution-arn"    = { description = "Resolver API execution ARN.", value = module.resolver_gateway.api_execution_arn }
    "shared/resolver-gateway/function-name"        = { description = "Resolver Lambda function name.", value = module.resolver_gateway.function_name }
    "shared/resolver-gateway/execution-role-arn"   = { description = "Resolver execution role.", value = module.resolver_gateway.execution_role_arn }
    "shared/resolver-gateway/security-group-id"    = { description = "Resolver gateway security group.", value = module.resolver_gateway.security_group_id }
    "shared/resolver-gateway/subnet-ids"           = { description = "Resolver private subnets.", value = join(",", module.resolver_vpc.private_subnet_ids) }
    "shared/resolver-gateway/reserved-concurrency" = { description = "Resolver reserved concurrency.", value = tostring(var.resolver_gateway_reserved_concurrency) }
    "shared/resolver-db/proxy-endpoint"            = { description = "Resolver DB proxy endpoint.", value = module.resolver_db.proxy_endpoint }
    "shared/resolver-cache/endpoint"               = { description = "Resolver cache endpoint.", value = module.resolver_cache.endpoint }
    "shared/resolver/vpc-id"                       = { description = "Resolver VPC id.", value = module.resolver_vpc.vpc_id }
  }
}
