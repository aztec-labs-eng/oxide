output "account_id" {
  value = local.account_id
}

output "region" {
  value = local.region
}

output "oidc_role_arns" {
  description = "Role-key → ARN, suitable for copy-paste into a GHA `role-to-assume` field."
  value       = module.github_oidc.role_arns
}

output "env_registry" {
  value = module.envs.env_registry
}

output "env_registry_json" {
  value = module.envs.env_registry_json
}

# ---------- KMS ----------

output "dev_kms_key_arn" {
  description = "Customer-managed KMS key ARN for dev S3 / ECR / Secrets Manager."
  value       = aws_kms_key.dev.arn
}

output "dev_kms_alias" {
  description = "Friendly alias for the dev KMS key."
  value       = aws_kms_alias.dev.name
}

# ---------- ECR ----------

output "ecr_repository_urls" {
  description = "Map of repo name → repo URL. cd-dev's push-images job consumes this."
  value       = module.ecr.repository_urls
}

# ---------- Env-registry bucket + CloudFront ----------

output "env_registry_bucket_id" {
  description = "S3 bucket hosting dev.json behind CloudFront."
  value       = module.env_registry_bucket.bucket_id
}

output "env_registry_cloudfront_distribution_id" {
  description = "CloudFront distribution fronting the env-registry bucket. cd-dev invalidates after update-env-registry."
  value       = module.env_registry_bucket.cloudfront_distribution_id
}

output "env_registry_dev_json_url" {
  description = "Convenience URL for fetching dev.json."
  value       = module.env_registry_bucket.dev_json_url
}

# ---------- TEE host ----------

output "nitro_host_instance_id" {
  description = "EC2 instance ID for `aws ssm send-command --instance-ids <id>`."
  value       = module.nitro_host.instance_id
}

output "nitro_host_public_ip" {
  description = "Public (Elastic) IP for the TEE host. Plug into TEE_ENCLAVE_HTTP_URL after the first deploy."
  value       = module.nitro_host.public_ip
}

output "nitro_host_proxy_url" {
  description = "TEE proxy URL clients hit."
  value       = module.nitro_host.proxy_url
}

# ---------- Static sites ----------

output "registration_ui_bucket_id" {
  value = module.registration_ui.bucket_id
}

output "registration_ui_url" {
  description = "Cloudfront URL for the registration UI. Cosmetic until a custom domain lands."
  value       = module.registration_ui.site_url
}

output "registration_ui_cloudfront_distribution_id" {
  value = module.registration_ui.cloudfront_distribution_id
}

output "predicate_docs_bucket_id" {
  value = module.predicate_docs.bucket_id
}

output "predicate_docs_url" {
  description = "Cloudfront URL for the predicate docs. Cosmetic until a custom domain lands."
  value       = module.predicate_docs.site_url
}

output "predicate_docs_cloudfront_distribution_id" {
  value = module.predicate_docs.cloudfront_distribution_id
}

# ---------- SSM config namespace ----------

output "ssm_param_name_prefix" {
  description = "Prefix every dev SSM parameter shares (`/oxide/dev/`). Use in IAM wildcards."
  value       = module.dev_config.name_prefix
}
