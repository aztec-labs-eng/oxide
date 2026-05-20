output "id" {
  description = "Bucket ID (same as name)."
  value       = aws_s3_bucket.this.id
}

output "arn" {
  description = "Bucket ARN."
  value       = aws_s3_bucket.this.arn
}

output "bucket_regional_domain_name" {
  description = "Regional domain name suitable for CloudFront origin configuration."
  value       = aws_s3_bucket.this.bucket_regional_domain_name
}
