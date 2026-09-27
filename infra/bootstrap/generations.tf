variable "runtime_generations" {
  type    = set(string)
  default = []
  validation {
    condition     = alltrue([for generation in var.runtime_generations : can(regex("^[a-z][a-z0-9]{0,4}$", generation))])
    error_message = "Use a generation name with one to five lowercase letters or digits."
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

locals {
  generation_parameters = merge({}, [for generation in var.runtime_generations : {
    for name, value in {
      "svc-host/launch-template-id"         = module.service_host.launch_template_id
      "svc-host/eip-allocation-id"          = aws_eip.generation_services[generation].id
      "resolver-gateway/function-name"      = module.generation_gateway[generation].function_name
      "resolver-gateway/execution-role-arn" = module.generation_gateway[generation].execution_role_arn
      "resolver-gateway/security-group-id"  = module.generation_gateway[generation].security_group_id
      "resolver-gateway/subnet-ids"         = join(",", module.resolver_vpc.private_subnet_ids)
      "resolver-gateway/api-execution-arn"  = module.generation_gateway[generation].api_execution_arn
      "resolver-gateway/public-url"         = module.generation_gateway[generation].api_endpoint
      "resolver-gateway/throttle-rate"      = tostring(var.resolver_api_throttle_rate)
      "resolver-gateway/throttle-burst"     = tostring(var.resolver_api_throttle_burst)
      "account-service-url"                 = "http://${aws_eip.generation_services[generation].public_ip}:${local.account_service_port}"
    } : "${generation}/${name}" => value
  }]...)
}

resource "aws_ssm_parameter" "generation_handles" {
  for_each = local.generation_parameters
  name     = "${local.ssm_path_prefix}/generations/${each.key}"
  type     = "String"
  value    = each.value
}
