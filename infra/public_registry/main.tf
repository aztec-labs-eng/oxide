locals {
  bucket_name             = "${var.resource_prefix}-tee-public-${var.account_id}"
  github_repository_owner = "aztec-labs-eng"
  github_repository_name  = "oxide"
  github_repository_id    = "1206893493"
}

data "aws_caller_identity" "current" {}

resource "terraform_data" "account_guard" {
  input = data.aws_caller_identity.current.account_id

  lifecycle {
    precondition {
      condition     = data.aws_caller_identity.current.account_id == var.account_id
      error_message = "AWS credentials point at another account."
    }
  }
}

resource "aws_s3_bucket" "artifacts" {
  bucket        = local.bucket_name
  force_destroy = false

  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_s3_bucket_public_access_block" "artifacts" {
  bucket                  = aws_s3_bucket.artifacts.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "artifacts" {
  bucket = aws_s3_bucket.artifacts.id

  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_versioning" "artifacts" {
  bucket = aws_s3_bucket.artifacts.id

  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "artifacts" {
  bucket = aws_s3_bucket.artifacts.id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_cloudfront_origin_access_control" "artifacts" {
  name                              = "${var.resource_prefix}-tee-public-${var.account_id}"
  description                       = "CloudFront read access to public TEE artifacts"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

data "aws_cloudfront_cache_policy" "optimized" {
  name = "Managed-CachingOptimized"
}

resource "aws_cloudfront_distribution" "artifacts" {
  enabled         = true
  is_ipv6_enabled = true
  comment         = "Public, content-addressed Oxide TEE artifacts"

  origin {
    domain_name              = aws_s3_bucket.artifacts.bucket_regional_domain_name
    origin_id                = "${var.resource_prefix}-tee-public"
    origin_access_control_id = aws_cloudfront_origin_access_control.artifacts.id
  }

  default_cache_behavior {
    target_origin_id       = "${var.resource_prefix}-tee-public"
    viewer_protocol_policy = "redirect-to-https"
    allowed_methods        = ["GET", "HEAD"]
    cached_methods         = ["GET", "HEAD"]
    compress               = true
    cache_policy_id        = data.aws_cloudfront_cache_policy.optimized.id
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    cloudfront_default_certificate = true
  }
}

resource "aws_s3_bucket_policy" "artifacts" {
  bucket = aws_s3_bucket.artifacts.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "DenyInsecureTransport"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:*"
        Resource  = [aws_s3_bucket.artifacts.arn, "${aws_s3_bucket.artifacts.arn}/*"]
        Condition = { Bool = { "aws:SecureTransport" = "false" } }
      },
      {
        Sid       = "AllowCloudFrontTeeRead"
        Effect    = "Allow"
        Principal = { Service = "cloudfront.amazonaws.com" }
        Action    = "s3:GetObject"
        Resource  = "${aws_s3_bucket.artifacts.arn}/tee/v1/*"
        Condition = { StringEquals = { "AWS:SourceArn" = aws_cloudfront_distribution.artifacts.arn } }
      }
    ]
  })
}

data "aws_iam_policy_document" "publisher_assume" {
  statement {
    sid     = "GitHubActionsReviewedTeePublication"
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
      values = [for environment in var.source_environments :
      "repo:${local.github_repository_owner}/${local.github_repository_name}:environment:${environment}"]
    }

    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:repository_id"
      values   = [local.github_repository_id]
    }

    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:ref"
      values   = tolist(var.allowed_refs)
    }
  }
}

resource "aws_iam_role" "publisher" {
  count                = var.publisher_enabled ? 1 : 0
  name                 = "${var.resource_prefix}-tee-public-publisher"
  description          = "Publish reviewed TEE artifacts to the public registry"
  assume_role_policy   = data.aws_iam_policy_document.publisher_assume.json
  max_session_duration = 7200
}

moved {
  from = aws_iam_role.publisher
  to   = aws_iam_role.publisher[0]
}

data "aws_iam_policy_document" "publisher" {
  statement {
    sid       = "WriteAndVerifyPublicTeeObjects"
    actions   = ["s3:PutObject", "s3:GetObject"]
    resources = ["${aws_s3_bucket.artifacts.arn}/tee/v1/*"]
  }
}

resource "aws_iam_role_policy" "publisher" {
  count  = var.publisher_enabled ? 1 : 0
  name   = "tee-public-objects"
  role   = aws_iam_role.publisher[0].id
  policy = data.aws_iam_policy_document.publisher.json
}

moved {
  from = aws_iam_role_policy.publisher
  to   = aws_iam_role_policy.publisher[0]
}
