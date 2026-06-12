output "role_arns" {
  description = "Map of role-key → role ARN."
  value = {
    for k, r in aws_iam_role.this : k => r.arn
  }
}
