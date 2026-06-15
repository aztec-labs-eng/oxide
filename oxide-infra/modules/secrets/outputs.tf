output "arn" {
  description = "Secret ARN. Use in IAM policies and in `aws secretsmanager get-secret-value --secret-id <arn>`."
  value       = aws_secretsmanager_secret.this.arn
}

output "name" {
  description = "Secret name (matches var.name)."
  value       = aws_secretsmanager_secret.this.name
}

output "id" {
  description = "Secret ID (same as arn for v1; AWS treats them interchangeably)."
  value       = aws_secretsmanager_secret.this.id
}
