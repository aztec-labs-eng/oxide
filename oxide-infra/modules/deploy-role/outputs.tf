output "role_name" {
  description = "Deploy role name (`oxide-<name>`)."
  value       = module.oidc.role_names[var.name]
}

output "role_arn" {
  description = "Deploy role ARN. Plug into the oxide repo's per-version deploy workflow's `role-to-assume`."
  value       = module.oidc.role_arns[var.name]
}

output "boundary_policy_arn" {
  description = "ARN of the permissions boundary capping this role."
  value       = aws_iam_policy.boundary.arn
}
