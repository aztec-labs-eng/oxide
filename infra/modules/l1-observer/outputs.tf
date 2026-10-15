output "execution_role_arn" {
  value = aws_iam_role.execution.arn
}

output "function_name" {
  value = local.name
}

output "security_group_id" {
  value = aws_security_group.this.id
}

output "state_bucket_name" {
  value = module.sipa_state_bucket.id
}
