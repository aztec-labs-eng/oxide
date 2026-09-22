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

# One CloudFront edge per generation, pointed at the generation host by the public DNS name of its Elastic IP. The
# resolver on that host serves the CCIP gateway and the deposit watcher in one process, and the host SG admits the
# resolver port only from CloudFront origin ranges.
module "generation_gateway" {
  for_each = var.runtime_generations
  source   = "../modules/resolver-gateway"

  name                = "resolver-gateway-${var.deployment_env_name}-${each.key}"
  deployment_env_name = "${var.deployment_env_name}-${each.key}"
  region              = var.region

  origin_domain    = "ec2-${replace(aws_eip.generation_services[each.key].public_ip, ".", "-")}.${local.ec2_public_dns_suffix}"
  origin_http_port = local.resolver_service_port

  alarm_sns_topic_arn                      = aws_sns_topic.resolver_budget.arn
  failed_request_threshold                 = var.alert_thresholds.resolver_failure_count
  failed_request_window_minutes            = var.alert_thresholds.resolver_failure_window_minutes
  watcher_stall_threshold_seconds          = var.alert_thresholds.watcher_stall_minutes * 60
  watcher_telemetry_missing_minutes        = var.alert_thresholds.watcher_missing_minutes
  watcher_broadcast_failure_threshold      = var.alert_thresholds.watcher_broadcast_failure_count
  watcher_broadcast_failure_window_minutes = var.alert_thresholds.watcher_broadcast_failure_window_minutes
  geo_blocked_countries                    = var.geo_blocked_countries
  tags                                     = { "oxide:generation" = each.key }
}

locals {
  generation_parameters = merge({}, [for generation in var.runtime_generations : {
    for name, value in {
      "svc-host/launch-template-id" = module.service_host.launch_template_id
      "svc-host/eip-allocation-id"  = aws_eip.generation_services[generation].id
      "resolver-gateway/public-url" = module.generation_gateway[generation].api_endpoint
      "resolver-gateway/log-group"  = module.generation_gateway[generation].log_group_name
      "account-service-url"         = "http://${aws_eip.generation_services[generation].public_ip}:${local.account_service_port}"
    } : "${generation}/${name}" => value
  }]...)
}

resource "aws_ssm_parameter" "generation_handles" {
  for_each = local.generation_parameters
  name     = "${local.ssm_path_prefix}/generations/${each.key}"
  type     = "String"
  value    = each.value
}
