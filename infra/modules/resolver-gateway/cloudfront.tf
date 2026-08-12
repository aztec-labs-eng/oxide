# CloudFront in front of the API Gateway HTTP API.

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

# The origin is the API Gateway HTTPS endpoint
locals {
  api_origin_host = replace(replace(aws_apigatewayv2_stage.default.invoke_url, "https://", ""), "/", "")
  api_origin_id   = "apigw-${var.name}"
}

resource "aws_cloudfront_distribution" "this" {
  enabled         = true
  is_ipv6_enabled = true
  comment         = "oxide ${var.name}: CCIP gateway CDN (edge WAF + geo)"
  http_version    = "http2"
  web_acl_id      = aws_wafv2_web_acl.cdn.arn

  origin {
    domain_name = local.api_origin_host
    origin_id   = local.api_origin_id

    custom_origin_config {
      http_port              = 80
      https_port             = 443
      origin_protocol_policy = "https-only"
      origin_ssl_protocols   = ["TLSv1.2"]
    }
  }

  default_cache_behavior {
    target_origin_id       = local.api_origin_id
    viewer_protocol_policy = "https-only"
    allowed_methods        = ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]
    cached_methods         = ["GET", "HEAD"]
    compress               = true

    # AWS-managed "CachingDisabled". Every resolve must reach the origin so the fleet-wide rate limiter
    # keyed on (client IP, name) sees it; SIPA answers can also update across resolves.
    cache_policy_id = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad"

    # AWS-managed "AllViewerAndCloudFrontHeaders-2022-06". Forwards every viewer header plus every
    # CloudFront-added header — including `CloudFront-Viewer-Address`, which the gateway reads as the
    # unforgeable client IP (CloudFront strips any client-supplied version before setting its own).
    origin_request_policy_id = "33f36d7e-f396-46d9-90e0-52428a34d9dc"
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
