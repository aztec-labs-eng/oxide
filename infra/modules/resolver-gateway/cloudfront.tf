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

# CORS is stamped at the edge, not at API Gateway: the gateway's CORS config ignores `Origin: null`, which is what
# sandboxed browser contexts (MetaMask's CCIP-Read fetch among them) send. This policy answers every request that
# carries an Origin header, whatever its value, and overrides whatever the origin returned.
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

# The origin is the API Gateway HTTPS endpoint
locals {
  api_origin_host = replace(replace(aws_apigatewayv2_stage.default.invoke_url, "https://", ""), "/", "")
  api_origin_id   = "apigw-${var.name}"
  host_origin_id  = "host-${var.name}"
  group_origin_id = "host-then-apigw-${var.name}"
  host_enabled    = var.host_origin_domain != ""
}

# Whitelist instead of a forward-everything managed policy: execute-api routes by Host, so a forwarded
# cloudfront.net Host gets a 403 ForbiddenException from API Gateway. A whitelisted `CloudFront-Viewer-Address`
# is added by CloudFront itself (any client-supplied copy is stripped), so the gateway reads it as the
# unforgeable client IP.
resource "aws_cloudfront_origin_request_policy" "api" {
  name = "oxide-${var.name}-apigw-origin"

  cookies_config {
    cookie_behavior = "none"
  }
  query_strings_config {
    query_string_behavior = "all"
  }
  # Origin + the two Access-Control-Request-* headers must pass through: API Gateway emits its CORS response
  # headers only when the request carries them, and browser wallets fetch the gateway cross-origin.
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

  # The gateway host is a larger EC2 instance than the Lambda memory quota allows, so it proves faster. It sits
  # outside the VPC-private tier, on a public EIP whose port admits only CloudFront's origin-facing ranges. It speaks
  # plain HTTP to CloudFront, like the service host did before the Lambda gateway.
  dynamic "origin" {
    for_each = local.host_enabled ? [1] : []
    content {
      domain_name = var.host_origin_domain
      origin_id   = local.host_origin_id
      # A dead host costs one 2s connect attempt before the failover, not the 3 x 10s default.
      connection_attempts = 1
      connection_timeout  = 2

      custom_origin_config {
        http_port              = var.host_origin_port
        https_port             = 443
        origin_protocol_policy = "http-only"
        origin_ssl_protocols   = ["TLSv1.2"]
      }
    }
  }

  # 429 and 4xx are answers, not faults, so they do not fail over. A 503 does: the host's limiter or store may be
  # unreachable while the Lambda path still works.
  dynamic "origin_group" {
    for_each = local.host_enabled ? [1] : []
    content {
      origin_id = local.group_origin_id
      failover_criteria {
        status_codes = [500, 502, 503, 504]
      }
      member {
        origin_id = local.host_origin_id
      }
      member {
        origin_id = local.api_origin_id
      }
    }
  }

  default_cache_behavior {
    target_origin_id       = local.host_enabled ? local.group_origin_id : local.api_origin_id
    viewer_protocol_policy = "https-only"
    # CloudFront allows an origin group only on a GET/HEAD/OPTIONS behavior. EIP-3668 clients use GET whenever the URL
    # template holds {data}, as the on-chain one does, so only a POST-mode client loses the gateway.
    allowed_methods = local.host_enabled ? ["GET", "HEAD", "OPTIONS"] : ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]
    cached_methods  = ["GET", "HEAD"]
    compress        = true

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
