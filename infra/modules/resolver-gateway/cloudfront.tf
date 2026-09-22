# CloudFront in front of the resolver service host.

resource "aws_wafv2_web_acl" "cdn" {
  name  = "oxide-${var.name}-cdn"
  scope = "CLOUDFRONT"

  default_action {
    allow {}
  }

  dynamic "rule" {
    for_each = length(var.geo_blocked_countries) > 0 ? [1] : []
    content {
      name     = "geo-block"
      priority = 1
      action {
        block {}
      }
      statement {
        geo_match_statement {
          country_codes = var.geo_blocked_countries
        }
      }
      visibility_config {
        cloudwatch_metrics_enabled = true
        metric_name                = "oxide-${var.name}-cdn-geo-block"
        sampled_requests_enabled   = true
      }
    }
  }

  visibility_config {
    cloudwatch_metrics_enabled = true
    metric_name                = "oxide-${var.name}-cdn-webacl"
    sampled_requests_enabled   = true
  }

  tags = var.tags
}

# CORS is stamped at the edge, not by the service: sandboxed browser contexts (MetaMask's CCIP-Read fetch among
# them) send `Origin: null`. This policy answers every request that carries an Origin header, whatever its value,
# and overrides whatever the origin returned.
resource "aws_cloudfront_response_headers_policy" "cors" {
  name = "oxide-${var.name}-cors"

  cors_config {
    origin_override                  = true
    access_control_allow_credentials = false
    access_control_allow_origins {
      items = ["*"]
    }
    access_control_allow_headers {
      items = ["*"]
    }
    access_control_allow_methods {
      items = ["GET", "POST", "OPTIONS", "HEAD"]
    }
  }
}

locals {
  origin_id = "host-${var.name}"
}

# Whitelist instead of a forward-everything managed policy. A whitelisted `CloudFront-Viewer-Address` is added by
# CloudFront itself (any client-supplied copy is stripped), so the gateway reads it as the unforgeable client IP —
# without it the rate limiter would key every viewer behind one POP into a single bucket.
resource "aws_cloudfront_origin_request_policy" "api" {
  name = "oxide-${var.name}-origin"

  cookies_config {
    cookie_behavior = "none"
  }
  query_strings_config {
    query_string_behavior = "all"
  }
  # Origin + the two Access-Control-Request-* headers must pass through so the edge CORS policy answers
  # preflights correctly; browser wallets fetch the gateway cross-origin.
  headers_config {
    header_behavior = "whitelist"
    headers {
      items = [
        "Accept",
        "Access-Control-Request-Headers",
        "Access-Control-Request-Method",
        "CloudFront-Viewer-Address",
        "Content-Type",
        "Origin",
      ]
    }
  }
}

resource "aws_cloudfront_distribution" "this" {
  enabled         = true
  is_ipv6_enabled = true
  comment         = "oxide ${var.name}: CCIP gateway CDN (edge WAF + geo)"
  http_version    = "http2"
  web_acl_id      = aws_wafv2_web_acl.cdn.arn

  # The service host, by the public DNS name of its Elastic IP. CloudFront needs a domain rather than an address,
  # and that name is stable from allocation, so it is known before any instance exists. Plain HTTP to the origin:
  # the host holds no certificate, and the SG admits only CloudFront's origin-facing ranges on this port.
  origin {
    domain_name = var.origin_domain
    origin_id   = local.origin_id

    custom_origin_config {
      http_port              = var.origin_http_port
      https_port             = 443
      origin_protocol_policy = "http-only"
      origin_ssl_protocols   = ["TLSv1.2"]
    }
  }

  default_cache_behavior {
    target_origin_id       = local.origin_id
    viewer_protocol_policy = "https-only"
    allowed_methods        = ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]
    cached_methods         = ["GET", "HEAD"]
    compress               = true

    # AWS-managed "CachingDisabled". Every resolve must reach the origin so the fleet-wide rate limiter
    # keyed on (client IP, name) sees it; SIPA answers can also update across resolves.
    cache_policy_id = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad"

    origin_request_policy_id   = aws_cloudfront_origin_request_policy.api.id
    response_headers_policy_id = aws_cloudfront_response_headers_policy.cors.id
  }

  # Geo enforcement lives at the WAF above;
  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    cloudfront_default_certificate = true
    minimum_protocol_version       = "TLSv1"
  }

  tags = var.tags
}
