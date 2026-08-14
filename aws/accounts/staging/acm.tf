# Staging cannot reuse prod's cert: an ACM wildcard matches one label, and a cert only attaches to
# load balancers in its own account and region.

resource "aws_acm_certificate" "oxide_zkmoney_staging" {
  count = var.enable_certificate ? 1 : 0

  domain_name               = var.domain_name
  subject_alternative_names = ["*.${var.domain_name}"]
  validation_method         = "DNS"

  lifecycle {
    create_before_destroy = true
  }
}

# The wildcard SAN validates with the same CNAME as its apex, so only the apex entry gets a record.
# Keys must be static: resource_record_name is unknown until the cert exists.
resource "aws_route53_record" "oxide_zkmoney_staging_cert_validation" {
  for_each = var.enable_certificate ? {
    for dvo in aws_acm_certificate.oxide_zkmoney_staging[0].domain_validation_options :
    dvo.domain_name => {
      name   = dvo.resource_record_name
      type   = dvo.resource_record_type
      record = dvo.resource_record_value
    } if !startswith(dvo.domain_name, "*.")
  } : {}

  allow_overwrite = true
  zone_id         = aws_route53_zone.oxide_zkmoney_staging.zone_id
  name            = each.value.name
  type            = each.value.type
  ttl             = 60
  records         = [each.value.record]
}

resource "aws_acm_certificate_validation" "oxide_zkmoney_staging" {
  count = var.enable_certificate ? 1 : 0

  certificate_arn         = aws_acm_certificate.oxide_zkmoney_staging[0].arn
  validation_record_fqdns = [for r in aws_route53_record.oxide_zkmoney_staging_cert_validation : r.fqdn]
}
