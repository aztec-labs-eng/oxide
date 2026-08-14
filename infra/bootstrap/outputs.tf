output "account_id" {
  value = var.account_id
}

output "env_name" {
  value = var.env_name
}

output "region" {
  value = var.region
}

# ---------- State backend (paste into backend.s3.tf after the first apply) ----------

output "backend_config" {
  description = "Snippet for backend.s3.tf. Run `terraform init -migrate-state` after enabling it. Each env gets its own state key."
  value = {
    bucket         = local.state_bucket_name
    key            = "oxide-infra/${var.env_name}/terraform.tfstate"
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

# ---------- Registry + static sites ----------

output "env_registry_bucket_id" {
  value = module.env_registry_bucket.bucket_id
}

output "env_registry_cloudfront_distribution_id" {
  value = module.env_registry_bucket.cloudfront_distribution_id
}

output "env_registry_json_url" {
  description = "Convenience URL for fetching <env>.json."
  # static-site exposes the CloudFront domain (no aliases are set on this
  # distribution), so reconstruct the registry's well-known path here.
  value = "https://${module.env_registry_bucket.cloudfront_domain_name}/${var.env_name}.json"
}

output "registration_ui_url" {
  value = module.registration_ui.site_url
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

output "resolver_service_url" {
  description = "Public HTTPS base URL for resolver-service (the ENS CCIP gateway), served by CloudFront."
  value       = "https://${module.resolver_cdn.domain_name}"
}

output "resolver_cdn_domain_name" {
  description = "CloudFront *.cloudfront.net domain fronting the service host."
  value       = module.resolver_cdn.domain_name
}

output "resolver_cdn_distribution_id" {
  description = "CloudFront distribution ID for the resolver front."
  value       = module.resolver_cdn.distribution_id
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
  description = "Prefix every shared SSM parameter shares (/oxide/<env>/). Use in IAM wildcards."
  value       = module.shared_config.name_prefix
}

# ---------- Signing keys ----------

output "signing_keys" {
  description = "Provisioned signing keys: ARN, alias, derived address and public key. Empty on any env with no keys/<env>.keys.yaml."
  value = {
    for id, k in module.signing_key : id => {
      arn                   = k.key_arn
      alias                 = k.alias
      address               = k.ethereum_address
      public_key            = k.public_key
      public_key_compressed = k.public_key_compressed
      byok                  = k.byok
    }
  }
}

output "signing_key_ci_role_arns" {
  description = "CI roles per key carrying a github block, keyed by role name. Empty on prod by design — prod deploys run from a laptop."
  value       = { for id, a in module.signing_access : id => a.github_role_arns if length(a.github_role_arns) > 0 }
}

output "key_inventory" {
  description = "Every manifest entry including the keys this root does not create — the declared inventory, not the built one."
  value       = merge([for r in module.key_registry : r.keys]...)
}

output "key_secrets_inventory" {
  description = "Declared non-key credentials. Inventory only: nothing provisions or wraps one at kms v0.1.0."
  value       = merge([for r in module.key_registry : r.secrets]...)
}
