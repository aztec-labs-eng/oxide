output "api_endpoint" {
  description = "Public HTTPS base URL of the gateway: the CloudFront domain fronting the service host, so viewers hit the WAF-protected edge. The on-chain resolver record points at this. No trailing slash; consumers append /{sender}/{data}.json."
  value       = "https://${aws_cloudfront_distribution.this.domain_name}"
}

output "cloudfront_distribution_id" {
  description = "CloudFront distribution ID for the public gateway edge."
  value       = aws_cloudfront_distribution.this.id
}

output "cloudfront_domain_name" {
  description = "CloudFront domain name for external health checks."
  value       = aws_cloudfront_distribution.this.domain_name
}

output "log_group_name" {
  description = "CloudWatch log group the service host ships resolver-service container logs to."
  value       = aws_cloudwatch_log_group.this.name
}
