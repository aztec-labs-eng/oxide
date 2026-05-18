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
