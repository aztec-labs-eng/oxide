output "names" {
  description = "Map of parameter key → full SSM name (/oxide/<env>/<key>). Use in `aws ssm get-parameter --name <full-name>` or in IAM policies."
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
  description = "The /oxide/<env>/ prefix every parameter shares. Useful for IAM wildcards: `arn:aws:ssm:*:*:parameter/oxide/<env>/*`."
  value       = "/oxide/${var.env_name}/"
}
