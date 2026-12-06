# Same /oxide/<env>/shared/fleet/* names the account bootstrap publishes, so the deploy's
# fleetShared() reads these without caring which state wrote them.

locals {
  fleet_shared_prefix = "/oxide/staging/shared/fleet"
}

resource "aws_ssm_parameter" "fleet_acm_certificate_arn" {
  count = var.enable_certificate ? 1 : 0

  name        = "${local.fleet_shared_prefix}/acm-certificate-arn"
  description = "Wildcard cert for per-version fleet ALB HTTPS listeners."
  type        = "String"
  value       = aws_acm_certificate_validation.oxide_zkmoney_staging[0].certificate_arn
}

resource "aws_ssm_parameter" "fleet_route53_zone_id" {
  name        = "${local.fleet_shared_prefix}/route53-zone-id"
  description = "Zone the per-version <version>.staging.oxide.zk.money records are created in."
  type        = "String"
  value       = aws_route53_zone.oxide_zkmoney_staging.zone_id
}

resource "aws_ssm_parameter" "fleet_domain_name" {
  name        = "${local.fleet_shared_prefix}/domain-name"
  description = "Apex domain fleet subdomains are cut under (<version>.<this value>)."
  type        = "String"
  value       = var.domain_name
}
