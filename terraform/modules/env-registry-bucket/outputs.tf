output "bucket_id" {
  description = "Bucket ID (same as name)."
  value       = module.bucket.id
}

output "bucket_arn" {
  description = "Bucket ARN. Use in IAM policies that scope reads/writes."
  value       = module.bucket.arn
}

output "cloudfront_distribution_id" {
  description = "CloudFront distribution ID. Use in `aws cloudfront create-invalidation --distribution-id <id>` after a write."
  value       = aws_cloudfront_distribution.this.id
}

output "cloudfront_distribution_arn" {
  description = "CloudFront distribution ARN. Surfaced for cross-account permission grants."
  value       = aws_cloudfront_distribution.this.arn
}

output "cloudfront_domain_name" {
  description = "Auto-generated cloudfront.net domain. Even when var.aliases is set, this remains the canonical origin and is what Route53 records should ALIAS to."
  value       = aws_cloudfront_distribution.this.domain_name
}

output "dev_json_url" {
  description = "Convenience URL clients use to fetch the env registry. Uses the first alias if any are set, otherwise the cloudfront.net domain."
  value       = "https://${length(var.aliases) > 0 ? var.aliases[0] : aws_cloudfront_distribution.this.domain_name}/dev.json"
}
