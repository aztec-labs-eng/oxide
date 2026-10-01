# One regional certificate serves the HTTPS ALBs of every TEE fleet in the environment.
resource "aws_acm_certificate" "tee_ingress" {
  domain_name       = "*.${local.manifest_hostname}"
  validation_method = "DNS"

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_acm_certificate_validation" "tee_ingress" {
  certificate_arn = aws_acm_certificate.tee_ingress.arn
  # ACM uses the same CNAME for a wildcard and its base domain in one account.
  validation_record_fqdns = [for record in aws_route53_record.certificate_validation : record.fqdn]

  lifecycle {
    precondition {
      condition = (
        one(aws_acm_certificate.tee_ingress.domain_validation_options).resource_record_name ==
        one(aws_acm_certificate.manifest.domain_validation_options).resource_record_name &&
        one(aws_acm_certificate.tee_ingress.domain_validation_options).resource_record_value ==
        one(aws_acm_certificate.manifest.domain_validation_options).resource_record_value
      )
      error_message = "TEE wildcard and manifest certificates must share the ACM DNS validation record."
    }
  }
}

resource "aws_ssm_parameter" "tee_ingress_certificate_arn" {
  name  = "/oxide/${var.environment}/shared/tee/ingress-certificate-arn"
  type  = "String"
  value = aws_acm_certificate_validation.tee_ingress.certificate_arn
}
