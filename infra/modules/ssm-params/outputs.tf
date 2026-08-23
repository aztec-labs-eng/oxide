output "names" {
  description = "Map of parameter keys to full SSM names."
  value = {
    for k, p in aws_ssm_parameter.this : k => p.name
  }
}

output "arns" {
  description = "Map of parameter key → ARN. Use in IAM policy statements to scope reads/writes to specific parameters."
  value = {
    for k, p in aws_ssm_parameter.this : k => p.arn
  }
}

output "name_prefix" {
  description = "Shared /oxide/<env>/ parameter prefix."
  value       = "/oxide/${var.env_name}/"
}
