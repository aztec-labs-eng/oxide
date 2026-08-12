# CloudFront in front of the API Gateway HTTP API. HTTP APIs cannot associate a WAF Web ACL directly
# (only REST APIs can — see the WAF `AssociateWebACL` supported-resource list), so the WAF sits on the
# CloudFront distribution instead. The distribution also becomes the public URL the on-chain resolver
# record points at, so a viewer that skips the CDN and hits the API Gateway URL directly is out of
# spec but not authenticated against — geo enforcement here is best-effort at the edge, not a hard
# gate. Anti-bypass (shared-secret header + origin verification) is deliberately not wired.
#
# The distribution takes the default `*.cloudfront.net` viewer cert. Bringing a custom domain is a
# separate change that also requires re-pushing the URL on-chain via `resolver_cutover`.

resource "aws_wafv2_web_acl" "cdn" {
  name  = "oxide-${var.name}-cdn"
  scope = "CLOUDFRONT"

  default_action {
    allow {}
  }

  # Geo-match materializes only when the country list is non-empty, so an env with no policy set stays
  # effectively open. The Web ACL still exists so the distribution's `web_acl_id` is uniform across
  # envs.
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

# The origin is the API Gateway HTTPS endpoint. `invoke_url` is `https://<api-id>.execute-api.<region>.amazonaws.com`;
# CloudFront's `domain_name` wants a bare host, so the scheme and any trailing slash come off here.
locals {
  api_origin_host = replace(replace(aws_apigatewayv2_stage.default.invoke_url, "https://", ""), "/", "")
  api_origin_id   = "apigw-${var.name}"
}

resource "aws_cloudfront_distribution" "this" {
  # checkov:skip=CKV_AWS_305:Not a website — the CCIP gateway has no root object. A default here would mask a misconfigured client (silent 200 on /).
  # checkov:skip=CKV_AWS_86:Access logging needs a dedicated log-group + retention budget; deferred with the rest of this bootstrap's logging posture. The origin Lambda's own log group is retained.
  # checkov:skip=CKV2_AWS_47:Log4j-style patterns are handled by AWS Managed Rules on the origin Lambda's runtime, not at the edge; this CDN only carries CCIP traffic to a controlled origin.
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

  # Geo enforcement lives at the WAF above; CloudFront's own restriction is unused so the two settings
  # never disagree.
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
