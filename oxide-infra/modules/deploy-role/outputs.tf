output "role_name" {
  description = "Deploy role name (`oxide-<name>`)."
  value       = aws_iam_role.this.name
}

output "role_arn" {
  description = "Deploy role ARN. Plug into the oxide repo's per-version deploy workflow's `role-to-assume`."
  value       = aws_iam_role.this.arn
}

output "boundary_policy_arn" {
  description = "ARN of the permissions boundary capping this role."
  value       = aws_iam_policy.boundary.arn
}
