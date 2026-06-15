output "bucket_id" {
  description = "Bucket ID (same as name)."
  value       = module.bucket.id
}

output "bucket_arn" {
  description = "Bucket ARN."
  value       = module.bucket.arn
}

output "cloudfront_distribution_id" {
  description = "CloudFront distribution ID. Use in `aws cloudfront create-invalidation --distribution-id <id>` after a sync."
  value       = aws_cloudfront_distribution.this.id
}

output "cloudfront_distribution_arn" {
  description = "CloudFront distribution ARN."
  value       = aws_cloudfront_distribution.this.arn
}

output "cloudfront_domain_name" {
  description = "Auto-generated cloudfront.net domain. Route53 ALIAS records point here even when aliases are set."
  value       = aws_cloudfront_distribution.this.domain_name
}

output "site_url" {
  description = "Convenience URL. Uses the first alias if set, otherwise the cloudfront.net domain."
  value       = "https://${length(var.aliases) > 0 ? var.aliases[0] : aws_cloudfront_distribution.this.domain_name}/"
}
