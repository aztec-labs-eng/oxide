output "name" {
  description = "Role name (`oxide-<key>`)."
  value       = aws_iam_role.this.name
}

output "arn" {
  description = "Role ARN."
  value       = aws_iam_role.this.arn
}

output "id" {
  description = "Role ID (numeric, used internally by AWS)."
  value       = aws_iam_role.this.id
}
