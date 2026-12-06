# These go into the zk.money zone's "oxide" NS record (obsidion-wallet iac/accounts/prod/dns.tf).
output "name_servers" {
  description = "Route 53 NS set for oxide.zk.money."
  value       = aws_route53_zone.oxide_zkmoney.name_servers
}

output "zone_id" {
  description = "Hosted zone ID for oxide.zk.money."
  value       = aws_route53_zone.oxide_zkmoney.zone_id
}

output "oxide_zkmoney_certificate_arn" {
  description = "Validated wildcard cert ARN, null until enable_certificate is on."
  value       = var.enable_certificate ? aws_acm_certificate_validation.oxide_zkmoney[0].certificate_arn : null
}

output "docs_name_servers" {
  description = "Route 53 NS set for the docs zone. These go into the oxide NS record of the aztec-labs.com zone."
  value       = aws_route53_zone.docs.name_servers
}

output "docs_bucket" {
  description = "Bucket the docs workflow syncs the site build to."
  value       = aws_s3_bucket.docs.id
}

output "docs_distribution_id" {
  description = "CloudFront distribution of the docs site. Set it as the DOCS_DISTRIBUTION_ID repository variable."
  value       = aws_cloudfront_distribution.docs.id
}

output "docs_publisher_role_arn" {
  description = "Role the docs workflow assumes to publish."
  value       = aws_iam_role.docs_publisher.arn
}
