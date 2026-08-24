output "zone_id" {
  description = "Hosted zone ID for staging.oxide.zk.money."
  value       = aws_route53_zone.oxide_zkmoney_staging.zone_id
}

# These replace the placeholder NS records in the parent oxide.zk.money zone.
output "name_servers" {
  description = "Route 53 NS set for staging.oxide.zk.money."
  value       = aws_route53_zone.oxide_zkmoney_staging.name_servers
}

output "oxide_zkmoney_staging_certificate_arn" {
  description = "Validated wildcard cert ARN; the environment prerequisite checker and fleet stack resolve it by declared names."
  value       = var.enable_certificate ? aws_acm_certificate_validation.oxide_zkmoney_staging[0].certificate_arn : null
}
