# ---------- Public EIF distribution ----------

locals {
  public_eifs_count  = var.public_eifs_enabled ? 1 : 0
  public_eifs_prefix = "artifacts/enclave/"
  public_eifs_path   = "/enclaves"
}

resource "aws_cloudfront_function" "public_eifs" {
  count   = local.public_eifs_count
  name    = "oxide-public-eifs-${var.deployment_env_name}"
  runtime = "cloudfront-js-2.0"
  comment = "Maps the public /enclaves/ paths to the EIF bucket keys."
  publish = true
  code    = <<-EOT
    function handler(event) {
      var request = event.request;
      var uri = request.uri;
      if (uri === '${local.public_eifs_path}' || uri === '${local.public_eifs_path}/') {
        var token = request.querystring['continuation-token'];
        request.uri = '/';
        request.querystring = {
          'list-type': { value: '2' },
          'prefix': { value: '${local.public_eifs_prefix}' },
          'delimiter': { value: '/' }
        };
        if (token && token.value) {
          request.querystring['continuation-token'] = { value: token.value };
        }
        return request;
      }
      var match = uri.match(/^\/enclaves\/([0-9a-f]{64})\/(oxide-tee\.eif|measurements\.json)$/);
      if (match) {
        request.uri = '/${local.public_eifs_prefix}' + match[1] + '/' + match[2];
        request.querystring = {};
        return request;
      }
      return { statusCode: 404, statusDescription: 'Not Found' };
    }
  EOT
}

# Every response from S3 carries `access-control-allow-origin: *`, so a web page can read the list
# and the measurements. A viewer-response function sets it: the AWS-managed SimpleCORS response
# headers policy leaves the header out when a request carries headers such as `priority`, which
# every browser fetch sends, and a response headers policy cannot set a CORS header as a custom one.
# Every request is a simple GET, so no preflight.
resource "aws_cloudfront_function" "public_eifs_cors" {
  count   = local.public_eifs_count
  name    = "oxide-public-eifs-cors-${var.deployment_env_name}"
  runtime = "cloudfront-js-2.0"
  comment = "Allows any origin to read the public EIF list and objects."
  publish = true
  code    = <<-EOT
    function handler(event) {
      var response = event.response;
      response.headers['access-control-allow-origin'] = { value: '*' };
      return response;
    }
  EOT
}

resource "aws_cloudfront_origin_access_control" "public_eifs" {
  count                             = local.public_eifs_count
  name                              = "${module.eif_bucket.id}-oac"
  description                       = "OAC for the public EIF distribution."
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

# The list requests. The function sets the query strings, so they are also the cache key.
resource "aws_cloudfront_cache_policy" "public_eifs_list" {
  count       = local.public_eifs_count
  name        = "oxide-public-eifs-list-${var.deployment_env_name}"
  comment     = "Short-lived cache for S3 list requests on the public EIF prefix."
  min_ttl     = 0
  default_ttl = 300
  max_ttl     = 300

  parameters_in_cache_key_and_forwarded_to_origin {
    enable_accept_encoding_gzip   = true
    enable_accept_encoding_brotli = true
    cookies_config {
      cookie_behavior = "none"
    }
    headers_config {
      header_behavior = "none"
    }
    query_strings_config {
      query_string_behavior = "whitelist"
      query_strings {
        items = ["list-type", "prefix", "delimiter", "continuation-token"]
      }
    }
  }
}

# The same geo-block as the fleet ALBs and the resolver gateway's CDN, from the same
# geo_blocked_countries list. A CloudFront web ACL must be created in us-east-1.
resource "aws_wafv2_web_acl" "public_eifs" {
  count = local.public_eifs_count
  name  = "oxide-public-cdn-${var.deployment_env_name}"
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
        metric_name                = "oxide-public-cdn-geo-block-${var.deployment_env_name}"
        sampled_requests_enabled   = true
      }
    }
  }

  visibility_config {
    cloudwatch_metrics_enabled = true
    metric_name                = "oxide-public-cdn-webacl-${var.deployment_env_name}"
    sampled_requests_enabled   = true
  }

  tags = var.tags
}

resource "aws_cloudfront_distribution" "public_eifs" {
  # checkov:skip=CKV_AWS_305:Path-served objects only. A default root object would hide a wrong client URL behind a 200 on /.
  count           = local.public_eifs_count
  enabled         = true
  is_ipv6_enabled = true
  comment         = "oxide public CDN (${var.deployment_env_name})"
  price_class     = "PriceClass_All"
  http_version    = "http2"
  aliases         = [var.public_eifs_dns.domain_name]
  web_acl_id      = aws_wafv2_web_acl.public_eifs[0].arn

  origin {
    domain_name              = module.eif_bucket.bucket_regional_domain_name
    origin_id                = "s3-${module.eif_bucket.id}"
    origin_access_control_id = aws_cloudfront_origin_access_control.public_eifs[0].id
  }

  # The list at /enclaves/, and the 404 for every path the function does not map.
  default_cache_behavior {
    target_origin_id       = "s3-${module.eif_bucket.id}"
    viewer_protocol_policy = "redirect-to-https"
    allowed_methods        = ["GET", "HEAD"]
    cached_methods         = ["GET", "HEAD"]
    compress               = true
    cache_policy_id        = aws_cloudfront_cache_policy.public_eifs_list[0].id

    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.public_eifs[0].arn
    }

    function_association {
      event_type   = "viewer-response"
      function_arn = aws_cloudfront_function.public_eifs_cors[0].arn
    }
  }

  # The EIFs and their measurements.
  ordered_cache_behavior {
    path_pattern           = "${local.public_eifs_path}/*/*"
    target_origin_id       = "s3-${module.eif_bucket.id}"
    viewer_protocol_policy = "redirect-to-https"
    allowed_methods        = ["GET", "HEAD"]
    cached_methods         = ["GET", "HEAD"]
    compress               = true
    # AWS-managed "CachingOptimized" policy. The objects never change after upload.
    cache_policy_id = "658327ea-f89d-4fab-a63d-7e88639e58f6"

    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.public_eifs[0].arn
    }

    function_association {
      event_type   = "viewer-response"
      function_arn = aws_cloudfront_function.public_eifs_cors[0].arn
    }
  }

  viewer_certificate {
    acm_certificate_arn      = var.public_eifs_dns.acm_certificate_arn
    ssl_support_method       = "sni-only"
    minimum_protocol_version = "TLSv1.2_2021"
  }

  # Geo enforcement lives at the WAF above.
  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  tags = merge(var.tags, { "oxide:purpose" = "public-cdn" })

  lifecycle {
    # The default *.cloudfront.net certificate fixes the minimum TLS version at TLSv1, so the public
    # CDN always serves its own name with a certificate that allows TLSv1.2 or later only.
    precondition {
      condition     = var.public_eifs_dns != null
      error_message = "public_eifs_enabled requires public_eifs_dns: a domain, its Route 53 zone and a us-east-1 ACM certificate (in the bootstrap, fleet_dns_enabled)."
    }
  }
}

# With ListBucket granted, a missing key under the prefix returns 404 instead of 403. The bucket has
# no other policy. Hosts and the deploy role reach it through same-account IAM identity policies,
# which this policy does not change.
data "aws_iam_policy_document" "public_eifs_bucket" {
  count = local.public_eifs_count

  statement {
    sid     = "AllowCloudFrontOacReadEnclaveArtifacts"
    effect  = "Allow"
    actions = ["s3:GetObject"]
    principals {
      type        = "Service"
      identifiers = ["cloudfront.amazonaws.com"]
    }
    resources = ["${module.eif_bucket.arn}/${local.public_eifs_prefix}*"]
    condition {
      test     = "StringEquals"
      variable = "AWS:SourceArn"
      values   = [aws_cloudfront_distribution.public_eifs[0].arn]
    }
  }

  statement {
    sid     = "AllowCloudFrontOacListEnclaveArtifacts"
    effect  = "Allow"
    actions = ["s3:ListBucket"]
    principals {
      type        = "Service"
      identifiers = ["cloudfront.amazonaws.com"]
    }
    resources = [module.eif_bucket.arn]
    condition {
      test     = "StringEquals"
      variable = "AWS:SourceArn"
      values   = [aws_cloudfront_distribution.public_eifs[0].arn]
    }
    condition {
      test     = "StringLike"
      variable = "s3:prefix"
      values   = ["${local.public_eifs_prefix}*"]
    }
  }
}

resource "aws_s3_bucket_policy" "public_eifs" {
  count  = local.public_eifs_count
  bucket = module.eif_bucket.id
  policy = data.aws_iam_policy_document.public_eifs_bucket[0].json
}

resource "aws_route53_record" "public_eifs" {
  for_each = var.public_eifs_enabled ? toset(["A", "AAAA"]) : toset([])
  zone_id  = var.public_eifs_dns.zone_id
  name     = var.public_eifs_dns.domain_name
  type     = each.value

  alias {
    name                   = aws_cloudfront_distribution.public_eifs[0].domain_name
    zone_id                = aws_cloudfront_distribution.public_eifs[0].hosted_zone_id
    evaluate_target_health = false
  }
}
