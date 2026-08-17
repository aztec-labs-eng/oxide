locals {
  secrets_prefix = "oxide/${var.env_name}/resolver"
  ssm_prefix     = "/oxide/${var.env_name}/resolver"
}

# RDS and ElastiCache each block for many minutes on creation. They get their own state so that wait
# holds no lock over the network or the edge — the same reason the protocol's AMI build is its own
# root. It is a lock boundary, not a stage.

data "aws_kms_alias" "resolver" { name = "alias/oxide-resolver-${var.env_name}" }
data "aws_ssm_parameter" "vpc_id" { name = "${local.ssm_prefix}/vpc-id" }
data "aws_ssm_parameter" "private_subnet_ids" { name = "${local.ssm_prefix}/private-subnet-ids" }
data "aws_ssm_parameter" "gateway_security_group_id" { name = "${local.ssm_prefix}/gateway/security-group-id" }
data "aws_ssm_parameter" "svc_host_security_group_id" { name = "${local.ssm_prefix}/svc-host/security-group-id" }
data "aws_ssm_parameter" "db_url_secret_arn" { name = "${local.ssm_prefix}/db-url-secret-arn" }
data "aws_ssm_parameter" "redis_url_secret_arn" { name = "${local.ssm_prefix}/redis-url-secret-arn" }

module "resolver_db" {
  source                    = "../../../../modules/resolver-db"
  name                      = "resolver-db-${var.env_name}"
  region                    = local.region
  vpc_id                    = data.aws_ssm_parameter.vpc_id.value
  private_subnet_ids        = split(",", data.aws_ssm_parameter.private_subnet_ids.value)
  gateway_security_group_id = data.aws_ssm_parameter.gateway_security_group_id.value
  watcher_security_group_id = data.aws_ssm_parameter.svc_host_security_group_id.value
  kms_key_arn               = data.aws_kms_alias.resolver.target_key_arn
  credential_secret_name    = "${local.secrets_prefix}/db-master"
  ephemeral                 = var.ephemeral
}

module "resolver_cache" {
  source                    = "../../../../modules/resolver-cache"
  name                      = "resolver-cache-${var.env_name}"
  vpc_id                    = data.aws_ssm_parameter.vpc_id.value
  private_subnet_ids        = split(",", data.aws_ssm_parameter.private_subnet_ids.value)
  gateway_security_group_id = data.aws_ssm_parameter.gateway_security_group_id.value
}

locals {
  resolver_db_url    = format("postgres://%s:%s@%s:5432/%s", module.resolver_db.master_username, urlencode(module.resolver_db.master_password), module.resolver_db.proxy_endpoint, module.resolver_db.database_name)
  resolver_redis_url = format("rediss://:%s@%s:%d", urlencode(module.resolver_cache.auth_token), module.resolver_cache.endpoint, module.resolver_cache.port)
}

resource "aws_secretsmanager_secret_version" "resolver_db_url" {
  secret_id                = data.aws_ssm_parameter.db_url_secret_arn.value
  secret_string_wo         = local.resolver_db_url
  secret_string_wo_version = parseint(substr(sha256(local.resolver_db_url), 0, 8), 16)
}

resource "aws_secretsmanager_secret_version" "resolver_redis_url" {
  secret_id                = data.aws_ssm_parameter.redis_url_secret_arn.value
  secret_string_wo         = local.resolver_redis_url
  secret_string_wo_version = parseint(substr(sha256(local.resolver_redis_url), 0, 8), 16)
}

module "shared_config" {
  source   = "../../../../modules/ssm-params"
  env_name = var.env_name
  parameters = {
    "resolver/db/proxy-endpoint" = { description = "Resolver DB proxy endpoint.", value = module.resolver_db.proxy_endpoint }
    "resolver/cache/endpoint"    = { description = "Resolver cache endpoint.", value = module.resolver_cache.endpoint }
  }
}
