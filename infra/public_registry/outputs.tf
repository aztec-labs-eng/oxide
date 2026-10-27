output "bucket" {
  value = aws_s3_bucket.artifacts.id
}

output "region" {
  value = var.aws_region
}

output "account_id" {
  value = var.account_id
}

output "publisher_role_arn" {
  value = try(aws_iam_role.publisher[0].arn, null)
}

output "base_url" {
  value = "https://${aws_cloudfront_distribution.artifacts.domain_name}/"
}

output "distribution_id" {
  value = aws_cloudfront_distribution.artifacts.id
}
