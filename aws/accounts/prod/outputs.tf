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
  description = "Validated wildcard cert ARN; pin this in infra/oxide/bootstrap/envs/prod.tfvars when enabling fleet HTTPS."
  value       = var.enable_certificate ? aws_acm_certificate_validation.oxide_zkmoney[0].certificate_arn : null
}
