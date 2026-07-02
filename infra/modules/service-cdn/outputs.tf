output "domain_name" {
  description = "Auto-generated *.cloudfront.net domain serving HTTPS. The resolver base URL is `https://<this>`."
  value       = aws_cloudfront_distribution.this.domain_name
}

output "distribution_id" {
  description = "CloudFront distribution ID. Use in `aws cloudfront create-invalidation` (rarely needed — caching is disabled)."
  value       = aws_cloudfront_distribution.this.id
}

output "arn" {
  description = "CloudFront distribution ARN."
  value       = aws_cloudfront_distribution.this.arn
}
