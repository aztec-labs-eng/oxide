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

# The state backend is one account-global singleton, owned by the env that manages this account's
# globals. The env-scoped `key` keeps every env's state object distinct within the one bucket; a
# co-resident env reuses the owner's bucket/table/KMS but writes to its own key.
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
  description = "Role-key → ARN (currently just ci-readonly; bootstrap is hand-applied). Empty for a co-resident env that reuses the owner env's roles."
  value       = var.manage_account_globals ? module.github_oidc[0].role_arns : {}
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
  value = aws_kms_key.app.arn
}

output "app_kms_alias" {
  value = aws_kms_alias.app.name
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
  value       = module.env_registry_bucket.dev_json_url
}

output "registration_ui_url" {
  value = module.registration_ui.site_url
}

# ---------- TEE host substrate ----------

output "tee_host_launch_template_id" {
  description = "Launch template the per-version deploy launches per-version hosts from."
  value       = module.tee_host.launch_template_id
}

output "tee_host_security_group_id" {
  value = module.tee_host.security_group_id
}

output "tee_host_instance_profile_arn" {
  value = module.tee_host.instance_profile_arn
}

output "tee_host_role_arn" {
  value = module.tee_host.host_role_arn
}

# ---------- SSM ----------

output "ssm_param_name_prefix" {
  description = "Prefix every shared SSM parameter shares (/oxide/<env>/). Use in IAM wildcards."
  value       = module.shared_config.name_prefix
}
