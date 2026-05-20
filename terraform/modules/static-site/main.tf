terraform {
  required_version = ">= 1.5.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.40, < 7.0"
    }
  }
}

# Generic static-site wrapper: private S3 + CloudFront with Origin Access
# Control + SPA-friendly error responses (403/404 → /index.html with HTTP
# 200, so client-side routing works under deep-linked URLs).
#
# Shape is intentionally identical to env-registry-bucket where the
# constraints overlap (private bucket, OAC, writer-encrypted-only). The
# differences:
#   - SPA error fallback (env registry serves one well-known file; static
#     sites serve a routed app).
#   - No name-pattern enforcement (env registry uses the OPA whitelist
#     escape hatch; static sites stay strictly private).
#   - Optional default root object — Vite + React typically wants
#     `index.html`; doc generators sometimes want bare directories.

module "bucket" {
  source          = "../secure-bucket"
  name            = var.bucket_name
  kms_key_arn     = var.kms_key_arn
  log_bucket_name = var.log_bucket_name
  tags            = merge(var.tags, { "oxide:purpose" = var.purpose })
}

# ---------- CloudFront Origin Access Control ----------

resource "aws_cloudfront_origin_access_control" "this" {
  name                              = "${var.bucket_name}-oac"
  description                       = "OAC for ${var.bucket_name} -> CloudFront."
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

# ---------- CloudFront distribution ----------

resource "aws_cloudfront_distribution" "this" {
  enabled             = true
  is_ipv6_enabled     = true
  comment             = "oxide ${var.purpose} (${var.env})"
  price_class         = var.price_class
  http_version        = "http2"
  aliases             = var.aliases
  default_root_object = var.default_root_object

  origin {
    domain_name              = module.bucket.bucket_regional_domain_name
    origin_id                = "s3-${var.bucket_name}"
    origin_access_control_id = aws_cloudfront_origin_access_control.this.id
  }

  default_cache_behavior {
    target_origin_id       = "s3-${var.bucket_name}"
    viewer_protocol_policy = "redirect-to-https"
    allowed_methods        = ["GET", "HEAD"]
    cached_methods         = ["GET", "HEAD"]
    compress               = true
    # AWS-managed "CachingOptimized" policy. CloudFront invalidates after
    # every cd-dev deploy, so longer TTLs are fine.
    cache_policy_id = "658327ea-f89d-4fab-a63d-7e88639e58f6"
  }

  # SPA fallback: any 403/404 from S3 (e.g. /some/deep/route in a
  # client-routed app) gets rewritten to /index.html with a 200. Turn off
  # by passing spa_fallback = false for sites that genuinely want 404 pages.
  dynamic "custom_error_response" {
    for_each = var.spa_fallback ? toset([403, 404]) : toset([])
    content {
      error_code            = custom_error_response.value
      response_code         = 200
      response_page_path    = "/${var.default_root_object}"
      error_caching_min_ttl = 10
    }
  }

  viewer_certificate {
    cloudfront_default_certificate = var.acm_certificate_arn == ""
    acm_certificate_arn            = var.acm_certificate_arn == "" ? null : var.acm_certificate_arn
    ssl_support_method             = var.acm_certificate_arn == "" ? null : "sni-only"
    minimum_protocol_version       = var.acm_certificate_arn == "" ? "TLSv1" : "TLSv1.2_2021"
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  tags = merge(var.tags, { "oxide:purpose" = var.purpose })

  lifecycle {
    precondition {
      condition     = length(var.aliases) == 0 || var.acm_certificate_arn != ""
      error_message = "Setting aliases requires an acm_certificate_arn in us-east-1 covering those names."
    }
  }
}

# ---------- Bucket policy: CloudFront reads + writer-role writes ----------

data "aws_iam_policy_document" "bucket" {
  # CloudFront (via the OAC) gets s3:GetObject. Scoped to the specific
  # distribution ARN — no other distribution in the account can read.
  statement {
    sid     = "AllowCloudFrontOacRead"
    effect  = "Allow"
    actions = ["s3:GetObject"]
    principals {
      type        = "Service"
      identifiers = ["cloudfront.amazonaws.com"]
    }
    resources = ["${module.bucket.arn}/*"]
    condition {
      test     = "StringEquals"
      variable = "AWS:SourceArn"
      values   = [aws_cloudfront_distribution.this.arn]
    }
  }

  # Writer role (cd-dev) syncs the built assets. PutObject + DeleteObject
  # (atomic-rename-style syncs need delete). The SSE condition only attaches
  # to PutObject — DeleteObject doesn't carry an SSE header, and AWS rejects
  # the condition + action pairing if we try. `s3:PutObjectAcl` is dropped
  # because secure-bucket sets BucketOwnerEnforced (ACLs disabled).
  statement {
    sid     = "AllowWriterPut"
    effect  = "Allow"
    actions = ["s3:PutObject"]
    principals {
      type        = "AWS"
      identifiers = [var.writer_role_arn]
    }
    resources = ["${module.bucket.arn}/*"]
    condition {
      test     = "StringEquals"
      variable = "s3:x-amz-server-side-encryption"
      values   = ["aws:kms"]
    }
  }

  statement {
    sid     = "AllowWriterDelete"
    effect  = "Allow"
    actions = ["s3:DeleteObject"]
    principals {
      type        = "AWS"
      identifiers = [var.writer_role_arn]
    }
    resources = ["${module.bucket.arn}/*"]
  }

  statement {
    sid     = "AllowWriterList"
    effect  = "Allow"
    actions = ["s3:ListBucket"]
    principals {
      type        = "AWS"
      identifiers = [var.writer_role_arn]
    }
    resources = [module.bucket.arn]
    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["true"]
    }
  }
}

resource "aws_s3_bucket_policy" "this" {
  bucket = module.bucket.id
  policy = data.aws_iam_policy_document.bucket.json
}
