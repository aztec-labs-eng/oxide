output "role_arns" {
  description = "Map of role-key → role ARN."
  value = {
    for k, r in aws_iam_role.this : k => r.arn
  }
}

output "role_names" {
  description = "Map of role-key → role name (oxide-<key>)."
  value = {
    for k, r in aws_iam_role.this : k => r.name
  }
}
