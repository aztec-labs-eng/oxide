output "provider_arn" {
  description = "ARN of the GitHub Actions OIDC provider."
  value       = aws_iam_openid_connect_provider.github.arn
}

output "role_arns" {
  description = "Map of role-key → role ARN."
  value = {
    for k, r in aws_iam_role.this : k => r.arn
  }
}
