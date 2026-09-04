output "account_id" {
  value = var.account_id
}

output "deployment_env_name" {
  value = var.deployment_env_name
}

output "region" {
  value = var.region
}

# ---------- State backend (paste into backend.s3.tf after the first apply) ----------

output "backend_config" {
  description = "Snippet for backend.s3.tf. Run `terraform init -migrate-state` after enabling it. Each env gets its own state key."
  value = {
    bucket         = local.state_bucket_name
    key            = "oxide-infra/${var.deployment_env_name}/terraform.tfstate"
    region         = var.region
    dynamodb_table = var.lock_table_name
    kms_key_id     = var.state_kms_alias
    encrypt        = true
  }
}

# ---------- IAM ----------

output "oidc_provider_arn" {
  value = local.oidc_provider_arn
}

output "oidc_role_arns" {
  description = "Role-key → ARN (currently just ci-readonly; bootstrap is hand-applied)."
  value       = module.github_oidc.role_arns
}

output "deploy_role_arn" {
  description = "Scoped per-version deploy role ARN. Plug into the oxide repo's per-version deploy workflow's role-to-assume."
  value       = module.deploy_role.role_arn
}

output "deploy_boundary_policy_arn" {
  description = "Permissions boundary capping the deploy role."
  value       = module.deploy_role.boundary_policy_arn
}

# ---------- KMS ----------

output "app_kms_key_arn" {
  value = module.app_kms.arn
}

output "app_kms_alias" {
  value = module.app_kms.alias_name
}

# ---------- ECR ----------

output "ecr_repository_urls" {
  value = module.ecr.repository_urls
}

# ---------- Deployment-env manifest + static sites ----------

output "deployment_env_manifest_bucket_id" {
  value = module.deployment_env_manifest_bucket.bucket_id
}

output "deployment_env_manifest_cloudfront_distribution_id" {
  value = module.deployment_env_manifest_bucket.cloudfront_distribution_id
}

output "deployment_env_manifest_json_url" {
  description = "Convenience URL for fetching <deployment-env>.json."
  # static-site exposes the CloudFront domain (no aliases are set on this
  # distribution), so reconstruct the manifest's well-known path here.
  value = "https://${module.deployment_env_manifest_bucket.cloudfront_domain_name}/${var.deployment_env_name}.json"
}

output "registration_ui_url" {
  value = module.registration_ui.site_url
}

output "operational_alerting" {
  description = "Operational alert delivery and external health-check resources."
  value = {
    slack_enabled                    = local.slack_alerting_enabled
    slack_configuration_arn          = local.slack_alerting_enabled ? aws_chatbot_slack_channel_configuration.alerts[0].chat_configuration_arn : null
    critical_alert_topic_arn         = local.slack_alerting_enabled ? aws_sns_topic.critical_alerts[0].arn : null
    resolver_health_check_id         = aws_route53_health_check.resolver_gateway.id
    deployment_manifest_health_check = aws_route53_health_check.deployment_env_manifest.id
  }
}

# ---------- TEE host substrate ----------

output "tee_host_instance_profile_arn" {
  value = module.tee_host.instance_profile_arn
}

output "tee_host_role_arn" {
  value = module.tee_host.host_role_arn
}

# ---------- Off-chain service substrate ----------

output "service_host_launch_template_id" {
  description = "Launch template the per-env service deploy launches the svc host from."
  value       = module.service_host.launch_template_id
}

output "service_host_security_group_id" {
  value = module.service_host.security_group_id
}

output "service_host_instance_profile_arn" {
  value = module.service_host.instance_profile_arn
}

output "service_host_role_arn" {
  value = module.service_host.host_role_arn
}

output "service_host_eip_allocation_id" {
  description = "Allocation ID of the service host's stable EIP. The per-env service deploy associates it to the launched instance."
  value       = aws_eip.svc_host.id
}

output "service_host_eip_public_ip" {
  description = "Stable public IP of the service host. account-service is reached here directly."
  value       = aws_eip.svc_host.public_ip
}

output "account_service_url" {
  description = "Public base URL for account-service. Plain HTTP on the host's stable EIP (testnet-only)."
  value       = "http://${aws_eip.svc_host.public_ip}:${local.account_service_port}"
}

# ---------- Resolver gateway substrate ----------

output "resolver_gateway_api_endpoint" {
  description = "HTTP API base URL of the elastic resolver gateway."
  value       = module.resolver_gateway.api_endpoint
}

output "resolver_gateway_function_name" {
  description = "Name the deploy stage script creates/updates the gateway function under."
  value       = module.resolver_gateway.function_name
}

output "resolver_db_proxy_endpoint" {
  description = "RDS Proxy hostname for the resolver store."
  value       = module.resolver_db.proxy_endpoint
}

output "resolver_cache_endpoint" {
  description = "Primary endpoint of the resolver rate-limiter cache."
  value       = module.resolver_cache.endpoint
}

output "resolver_vpc_id" {
  description = "VPC holding the resolver's data stores and gateway ENIs."
  value       = module.resolver_vpc.vpc_id
}

# ---------- SSM ----------

output "ssm_param_name_prefix" {
  description = "Prefix every shared SSM parameter shares (/oxide/<deployment-env>/). Use in IAM wildcards."
  value       = module.shared_config.name_prefix
}
