terraform {
  required_version = ">= 1.5.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.40, < 7.0"
    }
  }
}

# CloudFront distribution fronting an off-chain service, giving it trusted HTTPS on
# the default *.cloudfront.net cert — no custom domain, no ACM, no Route53. CloudFront
# terminates TLS at the edge and forwards plain HTTP to the origin (the service host's
# EIP) on origin_http_port; the host SG admits only CloudFront's origin-facing ranges
# on that port, so there is no direct-client bypass.
#
# Caching is disabled (CachingDisabled): the resolver gateway returns a fresh
# per-(sender, data) response, so there is nothing cacheable. AllViewerExceptHostHeader
# forwards every viewer header except Host — crucially X-Forwarded-For — so the
# gateway's per-(IP, name) rate limiter still sees the real client IP rather than
# a CloudFront edge IP.
#
# A CORS response-headers policy adds Access-Control-Allow-Origin so browser wallets
# (MetaMask's CCIP-Read fetch) can read the gateway's ENS-offchain responses. The gateway
# itself sends no CORS headers, so the edge supplies them.

resource "aws_cloudfront_distribution" "this" {
  # checkov:skip=CKV2_AWS_47:WAF is a deployment-env-level concern layered on out of band; not modelled here.
  # checkov:skip=CKV_AWS_68:WAF association deferred (matches the rest of this bootstrap's dev/staging posture).
  # checkov:skip=CKV_AWS_86:Access logging needs a dedicated log bucket; deferred.
  # checkov:skip=CKV_AWS_174:Default cert serves *.cloudfront.net, which fixes the minimum protocol version; a custom cert would let us raise it.
  enabled     = true
  comment     = "oxide ${var.name} (HTTPS front for the resolver service)"
  price_class = "PriceClass_100"

  origin {
    domain_name = var.origin_domain
    origin_id   = "host"
    custom_origin_config {
      http_port              = var.origin_http_port
      https_port             = 443
      origin_protocol_policy = "http-only"
      origin_ssl_protocols   = ["TLSv1.2"]
    }
  }

  default_cache_behavior {
    target_origin_id       = "host"
    viewer_protocol_policy = "redirect-to-https"
    allowed_methods        = ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]
    cached_methods         = ["GET", "HEAD"]
    compress               = true
    # Managed CachingDisabled — every gateway response is fresh per (sender, data).
    cache_policy_id = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad"
    # Managed AllViewerExceptHostHeader — forwards X-Forwarded-For, to which the edge appends the viewer's address.
    # The origin must be configured to trust exactly this one hop, or its per-IP rate limiter keys every request in
    # the region on one edge address.
    origin_request_policy_id   = "b689b0a8-53d0-40ab-baf2-68738e2966ac"
    response_headers_policy_id = aws_cloudfront_response_headers_policy.cors.id
  }

  viewer_certificate {
    cloudfront_default_certificate = true
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  tags = merge(var.tags, { "oxide:purpose" = var.name })
}

# CORS for the ENS-offchain (CCIP-Read) responses. MetaMask fetches the gateway from its
# extension context, a cross-origin browser fetch: without Access-Control-Allow-Origin the
# response is blocked and resolution fails. The CCIP GET is a simple request (no preflight);
# OPTIONS/POST are covered too for the POST variant.
resource "aws_cloudfront_response_headers_policy" "cors" {
  name    = "oxide-${var.name}-cors"
  comment = "Allow cross-origin browser (wallet) CCIP-Read fetches."

  cors_config {
    origin_override                  = true
    access_control_allow_credentials = false

    access_control_allow_headers {
      items = ["*"]
    }
    access_control_allow_methods {
      items = ["GET", "HEAD", "OPTIONS", "POST"]
    }
    access_control_allow_origins {
      items = ["*"]
    }
  }
}
