terraform {
  required_version = ">= 1.5.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.40, < 7.0"
    }
  }
}

# Hosts the env registry JSON (`dev.json`, the canonical list of deployed
# `dev-*` tag → portal/PCR0/EIF/SHA tuples). Architecture:
#
#   writer ─[ s3:PutObject ]→ S3 bucket (PRIVATE) ←[ s3:GetObject via OAC ]── CloudFront
#                                                                                  │
#                                                                                  ▼
#                                                                              public reads
#
# The S3 bucket stays private — no `block_public_*` toggles disabled. The
# OPA s3.rego whitelist (`oxide-env-registry-*`) exists as a future escape
# hatch, but the production path is CloudFront-with-OAC. Public-by-default
# S3 has too many footguns (mis-configured CORS, accidental ACL changes,
# request log leakage); CloudFront gives us caching, signed URL support
# in the future, and a TLS terminator we control.

module "bucket" {
  source          = "../secure-bucket"
  name            = var.bucket_name
  kms_key_arn     = var.kms_key_arn
  log_bucket_name = var.log_bucket_name
  tags            = merge(var.tags, { "oxide:purpose" = "env-registry" })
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
  # checkov:skip=CKV_AWS_305:Env-registry hosts JSON via explicit path (e.g. /dev.json) — no default root object semantics. A default would mask a misconfigured client (silent 200 on /).
  enabled         = true
  is_ipv6_enabled = true
  comment         = "oxide env registry (${var.env})"
  price_class     = var.price_class
  http_version    = "http2"
  aliases         = var.aliases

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
    # AWS-managed "CachingOptimized" policy. Short TTLs are unnecessary —
    # the writer invalidates `/dev.json` on every cd-dev deploy.
    cache_policy_id = "658327ea-f89d-4fab-a63d-7e88639e58f6"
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

  tags = merge(var.tags, { "oxide:purpose" = "env-registry" })

  lifecycle {
    # An alias change forces a distribution replacement which is rare and
    # expensive; surface it explicitly when it happens but don't accept it
    # silently.
    precondition {
      condition     = length(var.aliases) == 0 || var.acm_certificate_arn != ""
      error_message = "Setting aliases requires an acm_certificate_arn in us-east-1 covering those names."
    }
  }
}

# ---------- Bucket policy: CloudFront reads + writer-role writes ----------

data "aws_iam_policy_document" "bucket" {
  # CloudFront (via the OAC) gets s3:GetObject. Scoped to the specific
  # distribution ARN — no other CF distribution in the account can read.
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

  # Writer role (cd-dev) gets PutObject, with the KMS-encryption header
  # required so writes can't sneak in unencrypted. `s3:PutObjectAcl` is
  # deliberately omitted: the underlying secure-bucket sets
  # BucketOwnerEnforced, which disables ACLs entirely, AND AWS rejects the
  # SSE condition on a PutObjectAcl action since the header doesn't apply
  # to that API call.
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

  # Writer also needs ListBucket so atomic-rename style uploads can check
  # what's already there. SecureTransport keeps the OPA rule satisfied
  # without dragging in an aws_caller_identity refresh (the principal
  # already pins the account via its ARN).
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
