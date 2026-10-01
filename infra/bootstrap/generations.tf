variable "runtime_generations" {
  type    = set(string)
  default = []
  validation {
    condition     = alltrue([for generation in var.runtime_generations : can(regex("^[a-z][a-z0-9]{0,4}$", generation))])
    error_message = "Use a generation name with one to five lowercase letters or digits."
  }
}

# Generations that get an EC2 gateway host in front of their Lambda gateway. The key allocates the host's EIP, which
# the deploy associates when it launches the host. The value turns on the CloudFront origin group that sends resolves
# to the host first. Launch the host with the key alone, then set the value once the host answers /health.
variable "gateway_hosts" {
  type    = map(bool)
  default = {}
  validation {
    condition     = alltrue([for generation in keys(var.gateway_hosts) : contains(var.runtime_generations, generation)])
    error_message = "Each gateway_hosts key must be one of runtime_generations."
  }
}

resource "aws_eip" "generation_gateway_host" {
  for_each = var.gateway_hosts
  domain   = "vpc"
  tags = {
    Name               = "oxide-gw-${var.deployment_env_name}-${each.key}-host"
    "oxide:generation" = each.key
  }
}

resource "aws_eip" "generation_services" {
  for_each = var.runtime_generations
  domain   = "vpc"
  tags = {
    Name               = "oxide-svc-${var.deployment_env_name}-${each.key}-host"
    "oxide:generation" = each.key
  }
}

module "generation_gateway" {
  for_each = var.runtime_generations
  source   = "../modules/resolver-gateway"

  name                = "resolver-gateway-${var.deployment_env_name}-${each.key}"
  deployment_env_name = "${var.deployment_env_name}-${each.key}"
  account_id          = var.account_id
  region              = var.region
  vpc_id              = module.resolver_vpc.vpc_id
  kms_key_arn         = module.app_kms.arn
  runtime_secret_arns = [
    module.l1_rpc_url.arn,
    module.resolver_circuit_key.arn,
    aws_secretsmanager_secret.resolver_db_url.arn,
    aws_secretsmanager_secret.resolver_redis_url.arn,
  ]
  alarm_sns_topic_arn                      = aws_sns_topic.resolver_budget.arn
  throttle_rate                            = var.resolver_api_throttle_rate
  throttle_burst                           = var.resolver_api_throttle_burst
  failed_request_threshold                 = var.alert_thresholds.resolver_failure_count
  failed_request_window_minutes            = var.alert_thresholds.resolver_failure_window_minutes
  watcher_stall_threshold_seconds          = var.alert_thresholds.watcher_stall_minutes * 60
  watcher_telemetry_missing_minutes        = var.alert_thresholds.watcher_missing_minutes
  watcher_broadcast_failure_threshold      = var.alert_thresholds.watcher_broadcast_failure_count
  watcher_broadcast_failure_window_minutes = var.alert_thresholds.watcher_broadcast_failure_window_minutes
  geo_blocked_countries                    = var.geo_blocked_countries
  host_origin_domain                       = lookup(var.gateway_hosts, each.key, false) ? aws_eip.generation_gateway_host[each.key].public_dns : ""
  host_origin_port                         = local.resolver_service_port
  tags                                     = { "oxide:generation" = each.key }
}

resource "aws_vpc_security_group_ingress_rule" "generation_database" {
  for_each                     = var.runtime_generations
  security_group_id            = module.resolver_db.proxy_security_group_id
  referenced_security_group_id = module.generation_gateway[each.key].security_group_id
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
}

resource "aws_vpc_security_group_ingress_rule" "generation_cache" {
  for_each                     = var.runtime_generations
  security_group_id            = module.resolver_cache.security_group_id
  referenced_security_group_id = module.generation_gateway[each.key].security_group_id
  ip_protocol                  = "tcp"
  from_port                    = module.resolver_cache.port
  to_port                      = module.resolver_cache.port
}

# Gateway hosts run in the default VPC with the service host, so they reach the cache across the peering. The store
# already admits the default VPC CIDR. One rule serves every generation, because AWS rejects a duplicate rule.
resource "aws_vpc_security_group_ingress_rule" "cache_from_gateway_hosts" {
  count             = length(var.gateway_hosts) > 0 ? 1 : 0
  security_group_id = module.resolver_cache.security_group_id
  cidr_ipv4         = data.aws_vpc.default.cidr_block
  ip_protocol       = "tcp"
  from_port         = module.resolver_cache.port
  to_port           = module.resolver_cache.port
}

locals {
  generation_parameters = merge({}, [for generation in var.runtime_generations : {
    for name, value in merge({
      "svc-host/launch-template-id"         = module.service_host.launch_template_id
      "svc-host/eip-allocation-id"          = aws_eip.generation_services[generation].id
      "resolver-gateway/function-name"      = module.generation_gateway[generation].function_name
      "resolver-gateway/execution-role-arn" = module.generation_gateway[generation].execution_role_arn
      "resolver-gateway/security-group-id"  = module.generation_gateway[generation].security_group_id
      "resolver-gateway/subnet-ids"         = join(",", module.resolver_vpc.private_subnet_ids)
      "resolver-gateway/api-execution-arn"  = module.generation_gateway[generation].api_execution_arn
      "resolver-gateway/public-url"         = module.generation_gateway[generation].api_endpoint
      "account-service-url"                 = "http://${aws_eip.generation_services[generation].public_ip}:${local.account_service_port}"
      }, contains(keys(var.gateway_hosts), generation) ? {
      "gateway-host/eip-allocation-id" = aws_eip.generation_gateway_host[generation].id
    } : {}) : "${generation}/${name}" => value
  }]...)
}

resource "aws_ssm_parameter" "generation_handles" {
  for_each = local.generation_parameters
  name     = "${local.ssm_path_prefix}/generations/${each.key}"
  type     = "String"
  value    = each.value
}
