output "key_id" {
  description = "KMS key ID."
  value       = aws_kms_key.this.key_id
}

output "arn" {
  description = "KMS key ARN."
  value       = aws_kms_key.this.arn
}

output "alias_name" {
  description = "Alias name (including the `alias/` prefix)."
  value       = aws_kms_alias.this.name
}
