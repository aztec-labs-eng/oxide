# Public docs site: a static VitePress build of docs/, served from a private bucket through CloudFront at
# oxide.aztec-labs.com. The docs workflow syncs the build through the publisher role.
#
# This account owns the oxide.aztec-labs.com zone. The aztec-labs.com zone (aztec-labs-eng/iac,
# terraform/main/dns_records.tf) delegates it with an NS record that lists docs_name_servers. The certificate validates
# only after that delegation is live.

resource "aws_route53_zone" "docs" {
  name    = var.docs_domain_name
  comment = "${var.docs_domain_name} — managed by terraform (aws/accounts/prod)"
}

resource "aws_acm_certificate" "docs" {
  domain_name       = var.docs_domain_name
  validation_method = "DNS"

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_route53_record" "docs_cert_validation" {
  for_each = {
    for dvo in aws_acm_certificate.docs.domain_validation_options : dvo.domain_name => {
      name   = dvo.resource_record_name
      type   = dvo.resource_record_type
      record = dvo.resource_record_value
    }
  }

  allow_overwrite = true
  zone_id         = aws_route53_zone.docs.zone_id
  name            = each.value.name
  type            = each.value.type
  ttl             = 60
  records         = [each.value.record]
}

resource "aws_acm_certificate_validation" "docs" {
  certificate_arn         = aws_acm_certificate.docs.arn
  validation_record_fqdns = [for r in aws_route53_record.docs_cert_validation : r.fqdn]
}

locals {
  docs_bucket_name        = "oxide-docs-${var.account_id}"
  github_repository       = "aztec-labs-eng/oxide"
  github_repository_id    = "1206893493"
  docs_publisher_role_ref = "refs/heads/main"
}

resource "aws_s3_bucket" "docs" {
  bucket = local.docs_bucket_name
}

resource "aws_s3_bucket_public_access_block" "docs" {
  bucket                  = aws_s3_bucket.docs.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "docs" {
  bucket = aws_s3_bucket.docs.id

  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "docs" {
  bucket = aws_s3_bucket.docs.id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_cloudfront_origin_access_control" "docs" {
  name                              = local.docs_bucket_name
  description                       = "CloudFront read access to the docs site"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

# The site links with clean URLs: /guide/escrow is guide/escrow.html and /sdk/ is sdk/index.html.
resource "aws_cloudfront_function" "docs_clean_urls" {
  name    = "oxide-docs-clean-urls"
  runtime = "cloudfront-js-2.0"
  comment = "Map clean URLs to the HTML files of the docs build"
  publish = true
  code    = <<-EOT
    function handler(event) {
      var request = event.request;
      var uri = request.uri;
      if (uri.endsWith('/')) {
        request.uri = uri + 'index.html';
      } else if (uri.lastIndexOf('.') < uri.lastIndexOf('/')) {
        request.uri = uri + '.html';
      }
      return request;
    }
  EOT
}

data "aws_cloudfront_cache_policy" "docs" {
  name = "Managed-CachingOptimized"
}

resource "aws_cloudfront_distribution" "docs" {
  enabled             = true
  is_ipv6_enabled     = true
  comment             = "Oxide docs site"
  aliases             = [var.docs_domain_name]
  default_root_object = "index.html"
  price_class         = "PriceClass_100"

  origin {
    domain_name              = aws_s3_bucket.docs.bucket_regional_domain_name
    origin_id                = "oxide-docs"
    origin_access_control_id = aws_cloudfront_origin_access_control.docs.id
  }

  default_cache_behavior {
    target_origin_id       = "oxide-docs"
    viewer_protocol_policy = "redirect-to-https"
    allowed_methods        = ["GET", "HEAD"]
    cached_methods         = ["GET", "HEAD"]
    compress               = true
    cache_policy_id        = data.aws_cloudfront_cache_policy.docs.id

    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.docs_clean_urls.arn
    }
  }

  # A private bucket answers 403 for a missing key.
  custom_error_response {
    error_code            = 403
    response_code         = 404
    response_page_path    = "/404.html"
    error_caching_min_ttl = 60
  }

  custom_error_response {
    error_code            = 404
    response_code         = 404
    response_page_path    = "/404.html"
    error_caching_min_ttl = 60
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    acm_certificate_arn      = aws_acm_certificate_validation.docs.certificate_arn
    ssl_support_method       = "sni-only"
    minimum_protocol_version = "TLSv1.2_2021"
  }
}

resource "aws_s3_bucket_policy" "docs" {
  bucket = aws_s3_bucket.docs.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "DenyInsecureTransport"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:*"
        Resource  = [aws_s3_bucket.docs.arn, "${aws_s3_bucket.docs.arn}/*"]
        Condition = { Bool = { "aws:SecureTransport" = "false" } }
      },
      {
        Sid       = "AllowCloudFrontRead"
        Effect    = "Allow"
        Principal = { Service = "cloudfront.amazonaws.com" }
        Action    = "s3:GetObject"
        Resource  = "${aws_s3_bucket.docs.arn}/*"
        Condition = { StringEquals = { "AWS:SourceArn" = aws_cloudfront_distribution.docs.arn } }
      }
    ]
  })
}

resource "aws_route53_record" "docs" {
  for_each = toset(["A", "AAAA"])

  zone_id = aws_route53_zone.docs.zone_id
  name    = var.docs_domain_name
  type    = each.value

  alias {
    name                   = aws_cloudfront_distribution.docs.domain_name
    zone_id                = aws_cloudfront_distribution.docs.hosted_zone_id
    evaluate_target_health = false
  }
}

data "aws_iam_policy_document" "docs_publisher_assume" {
  statement {
    sid     = "GitHubActionsDocsDeployFromMain"
    actions = ["sts:AssumeRoleWithWebIdentity"]

    principals {
      type        = "Federated"
      identifiers = ["arn:aws:iam::${var.account_id}:oidc-provider/token.actions.githubusercontent.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:sub"
      values   = ["repo:${local.github_repository}:ref:${local.docs_publisher_role_ref}"]
    }

    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:repository_id"
      values   = [local.github_repository_id]
    }
  }
}

resource "aws_iam_role" "docs_publisher" {
  name                 = "oxide-docs-publisher"
  description          = "Sync the docs build to its bucket and invalidate the docs distribution"
  assume_role_policy   = data.aws_iam_policy_document.docs_publisher_assume.json
  max_session_duration = 3600
}

data "aws_iam_policy_document" "docs_publisher" {
  statement {
    sid       = "ListDocsBucket"
    actions   = ["s3:ListBucket"]
    resources = [aws_s3_bucket.docs.arn]
  }

  statement {
    sid       = "SyncDocsObjects"
    actions   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
    resources = ["${aws_s3_bucket.docs.arn}/*"]
  }

  statement {
    sid       = "InvalidateDocsDistribution"
    actions   = ["cloudfront:CreateInvalidation"]
    resources = [aws_cloudfront_distribution.docs.arn]
  }
}

resource "aws_iam_role_policy" "docs_publisher" {
  name   = "docs-publish"
  role   = aws_iam_role.docs_publisher.id
  policy = data.aws_iam_policy_document.docs_publisher.json
}
