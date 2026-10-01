resource "aws_acm_certificate" "manifest" {
  provider          = aws.use1
  domain_name       = local.manifest_hostname
  validation_method = "DNS"

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_route53_record" "certificate_validation" {
  for_each = {
    for option in aws_acm_certificate.manifest.domain_validation_options : option.domain_name => {
      name  = option.resource_record_name
      type  = option.resource_record_type
      value = option.resource_record_value
    }
  }

  zone_id = data.aws_route53_zone.parent.zone_id
  name    = each.value.name
  type    = each.value.type
  ttl     = 300
  records = [each.value.value]
}

resource "aws_acm_certificate_validation" "manifest" {
  provider                = aws.use1
  certificate_arn         = aws_acm_certificate.manifest.arn
  validation_record_fqdns = [for record in aws_route53_record.certificate_validation : record.fqdn]
}

resource "aws_cloudfront_origin_access_control" "manifest" {
  name                              = "oxidepoc-${var.environment}-manifest"
  description                       = "Signed access to the manifest prefix only"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

data "aws_cloudfront_cache_policy" "disabled" {
  name = "Managed-CachingDisabled"
}

resource "aws_cloudfront_response_headers_policy" "manifest" {
  name = "oxidepoc-${var.environment}-manifest-cors"

  cors_config {
    access_control_allow_credentials = false
    access_control_max_age_sec       = 600
    origin_override                  = true

    access_control_allow_headers {
      items = ["*"]
    }
    access_control_allow_methods {
      items = ["GET", "HEAD"]
    }
    access_control_allow_origins {
      items = ["*"]
    }
  }
}

resource "aws_cloudfront_distribution" "manifest" {
  enabled         = true
  is_ipv6_enabled = true
  comment         = "Oxide POC ${var.environment} deployment manifest"
  aliases         = [local.manifest_hostname]

  origin {
    domain_name              = aws_s3_bucket.this["releases"].bucket_regional_domain_name
    origin_id                = "oxidepoc-releases-manifest"
    origin_path              = "/manifest"
    origin_access_control_id = aws_cloudfront_origin_access_control.manifest.id
  }

  default_cache_behavior {
    target_origin_id           = "oxidepoc-releases-manifest"
    viewer_protocol_policy     = "redirect-to-https"
    allowed_methods            = ["GET", "HEAD"]
    cached_methods             = ["GET", "HEAD"]
    compress                   = true
    cache_policy_id            = data.aws_cloudfront_cache_policy.disabled.id
    response_headers_policy_id = aws_cloudfront_response_headers_policy.manifest.id
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    acm_certificate_arn      = aws_acm_certificate_validation.manifest.certificate_arn
    ssl_support_method       = "sni-only"
    minimum_protocol_version = "TLSv1.2_2021"
  }
}

resource "aws_route53_record" "manifest_a" {
  zone_id = data.aws_route53_zone.parent.zone_id
  name    = local.manifest_hostname
  type    = "A"

  alias {
    name                   = aws_cloudfront_distribution.manifest.domain_name
    zone_id                = aws_cloudfront_distribution.manifest.hosted_zone_id
    evaluate_target_health = false
  }
}

resource "aws_route53_record" "manifest_aaaa" {
  zone_id = data.aws_route53_zone.parent.zone_id
  name    = local.manifest_hostname
  type    = "AAAA"

  alias {
    name                   = aws_cloudfront_distribution.manifest.domain_name
    zone_id                = aws_cloudfront_distribution.manifest.hosted_zone_id
    evaluate_target_health = false
  }
}

resource "aws_s3_bucket_policy" "releases" {
  bucket = aws_s3_bucket.this["releases"].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "DenyInsecureTransport"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:*"
        Resource = [
          aws_s3_bucket.this["releases"].arn,
          "${aws_s3_bucket.this["releases"].arn}/*"
        ]
        Condition = { Bool = { "aws:SecureTransport" = "false" } }
      },
      {
        Sid       = "AllowCloudFrontManifestRead"
        Effect    = "Allow"
        Principal = { Service = "cloudfront.amazonaws.com" }
        Action    = "s3:GetObject"
        Resource  = "${aws_s3_bucket.this["releases"].arn}/manifest/*"
        Condition = { StringEquals = { "AWS:SourceArn" = aws_cloudfront_distribution.manifest.arn } }
      }
    ]
  })
}

data "aws_iam_policy_document" "releases_kms" {
  statement {
    sid       = "EnableAccountIAMPermissions"
    actions   = ["kms:*"]
    resources = ["*"]
    principals {
      type        = "AWS"
      identifiers = ["arn:aws:iam::${data.aws_caller_identity.current.account_id}:root"]
    }
  }

  statement {
    sid       = "AllowManifestCloudFrontRead"
    actions   = ["kms:Decrypt"]
    resources = ["*"]
    principals {
      type        = "Service"
      identifiers = ["cloudfront.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "AWS:SourceArn"
      values   = [aws_cloudfront_distribution.manifest.arn]
    }
  }
}

resource "aws_kms_key_policy" "releases" {
  key_id = aws_kms_key.releases.id
  policy = data.aws_iam_policy_document.releases_kms.json
}
