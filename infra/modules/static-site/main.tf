terraform {
  required_version = ">= 1.5.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.40, < 7.0"
    }
  }
}

# Private S3 + CloudFront (Origin Access Control) origin. Serves two shapes,
# selected by inputs:
#   - A routed SPA: spa_fallback = true rewrites 403/404 to the default root
#     object with a 200 so deep links resolve, and the writer syncs assets
#     (allow_writer_delete = true). Vite + React want default_root_object =
#     `index.html`.
#     = false, default_root_object = "" so a request to bare `/` 404s instead of
#     silently 200-ing, and allow_writer_delete = false for an overwrite-only
#     writer that never deletes.
# The bucket stays private in both cases — CloudFront-with-OAC is the only
# reader — and writes are gated on SSE-KMS. The OPA s3.rego whitelist that once
# let `oxide-env-registry-*` buckets be public was an unused escape hatch; the
# production path keeps the bucket private regardless of consumer.

module "bucket" {
  source          = "../secure-bucket"
  name            = var.bucket_name
  kms_key_arn     = var.kms_key_arn
  log_bucket_name = var.log_bucket_name
  force_destroy   = var.force_destroy_bucket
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
  # checkov:skip=CKV_AWS_305:Path-served consumers (default_root_object="") have no root-object semantics — a default would mask a misconfigured client (silent 200 on /). SPA consumers set default_root_object and satisfy this naturally.
  enabled             = true
  is_ipv6_enabled     = true
  comment             = "oxide ${var.purpose} (${var.env_name})"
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
    allowed_methods        = var.cors ? ["GET", "HEAD", "OPTIONS"] : ["GET", "HEAD"]
    cached_methods         = ["GET", "HEAD"]
    compress               = true
    # AWS-managed "CachingOptimized" policy. CloudFront invalidates after
    # every cd-dev deploy, so longer TTLs are fine.
    cache_policy_id = "658327ea-f89d-4fab-a63d-7e88639e58f6"
    # CORS mode: the AWS-managed "CORS-S3Origin" origin-request policy forwards Origin +
    # Access-Control-Request-* to S3 (which answers the preflight, see the bucket CORS config below),
    # and the AWS-managed "CORS-With-Preflight" response-headers policy stamps
    # `access-control-allow-origin: *` at the edge so cached responses never miss the header.
    origin_request_policy_id   = var.cors ? "88a5eaf4-2fd4-4709-b370-b4c650ea3fcf" : null
    response_headers_policy_id = var.cors ? "5cc3b908-e619-4b99-88e5-2cf7f45965bd" : null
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

# CORS mode: S3 answers the preflight OPTIONS that CloudFront forwards. Read-only, any origin.
resource "aws_s3_bucket_cors_configuration" "this" {
  count  = var.cors ? 1 : 0
  bucket = module.bucket.id

  cors_rule {
    allowed_methods = ["GET", "HEAD"]
    allowed_origins = ["*"]
    allowed_headers = ["*"]
    max_age_seconds = 86400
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

  # The environment publisher must name the CMK explicitly. `aws:kms` without a key id overrides
  # the bucket default with alias/aws/s3, producing objects CloudFront OAC cannot decrypt.
  dynamic "statement" {
    for_each = var.enforce_writer_kms_key_id ? [1] : []
    content {
      sid     = "DenyMissingWriterKmsKeyId"
      effect  = "Deny"
      actions = ["s3:PutObject"]
      principals {
        type        = "*"
        identifiers = ["*"]
      }
      resources = ["${module.bucket.arn}/*"]
      condition {
        test     = "Null"
        variable = "s3:x-amz-server-side-encryption-aws-kms-key-id"
        values   = ["true"]
      }
    }
  }

  dynamic "statement" {
    for_each = var.enforce_writer_kms_key_id ? [1] : []
    content {
      sid     = "DenyWrongWriterKmsKeyId"
      effect  = "Deny"
      actions = ["s3:PutObject"]
      principals {
        type        = "*"
        identifiers = ["*"]
      }
      resources = ["${module.bucket.arn}/*"]
      condition {
        test     = "StringNotEquals"
        variable = "s3:x-amz-server-side-encryption-aws-kms-key-id"
        values   = [var.kms_key_arn]
      }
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

  # A sync-style writer (SPA assets) needs DeleteObject; an overwrite-only writer
  # position so the rendered policy is unchanged for delete-enabled consumers.
  dynamic "statement" {
    for_each = var.allow_writer_delete ? [1] : []
    content {
      sid     = "AllowWriterDelete"
      effect  = "Allow"
      actions = ["s3:DeleteObject"]
      principals {
        type        = "AWS"
        identifiers = [var.writer_role_arn]
      }
      resources = ["${module.bucket.arn}/*"]
    }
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
