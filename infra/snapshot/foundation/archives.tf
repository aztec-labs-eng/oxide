# Verified snapshot archives. A host restores its rollup's archive from here on first boot. Versioning keeps the
# second copy that a lost volume needs: nobody can capture a v5 rollup again after teardown.
resource "aws_kms_key" "archives" {
  description             = "${local.name} snapshot archives"
  deletion_window_in_days = 30
  enable_key_rotation     = true
}
resource "aws_kms_key_policy" "archives" {
  key_id = aws_kms_key.archives.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(
      [{
        Sid       = "AccountAdministers"
        Effect    = "Allow"
        Principal = { AWS = "arn:aws:iam::${data.aws_caller_identity.current.account_id}:root" }
        Action    = "kms:*"
        Resource  = "*"
      }],
      [for distribution in aws_cloudfront_distribution.archives : {
        Sid       = "PublicArchiveRead"
        Effect    = "Allow"
        Principal = { Service = "cloudfront.amazonaws.com" }
        Action    = "kms:Decrypt"
        Resource  = "*"
        Condition = { StringEquals = { "AWS:SourceArn" = distribution.arn } }
      }]
    )
  })
}
resource "aws_kms_alias" "archives" {
  name          = "alias/${local.name}-archives"
  target_key_id = aws_kms_key.archives.key_id
}

module "archives" {
  source      = "../../modules/secure-bucket"
  name        = "${local.name}-archives-${data.aws_caller_identity.current.account_id}"
  kms_key_arn = aws_kms_key.archives.arn
}

resource "aws_s3_bucket_policy" "archives" {
  bucket = module.archives.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(
      [{
        Sid       = "DenyInsecureTransport"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:*"
        Resource  = [module.archives.arn, "${module.archives.arn}/*"]
        Condition = { Bool = { "aws:SecureTransport" = "false" } }
      }],
      [for distribution in aws_cloudfront_distribution.archives : {
        Sid       = "PublicArchiveRead"
        Effect    = "Allow"
        Principal = { Service = "cloudfront.amazonaws.com" }
        Action    = "s3:GetObject"
        Resource  = "${module.archives.arn}/*"
        Condition = { StringEquals = { "AWS:SourceArn" = distribution.arn } }
      }]
    )
  })
}

resource "aws_cloudfront_origin_access_control" "archives" {
  count                             = var.archive_public_read ? 1 : 0
  name                              = "${local.name}-archives"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

data "aws_cloudfront_cache_policy" "optimized" { name = "Managed-CachingOptimized" }

resource "aws_cloudfront_distribution" "archives" {
  count           = var.archive_public_read ? 1 : 0
  enabled         = true
  is_ipv6_enabled = true
  comment         = "${local.name} public snapshot archives"
  origin {
    domain_name              = module.archives.bucket_regional_domain_name
    origin_id                = "archives"
    origin_access_control_id = aws_cloudfront_origin_access_control.archives[0].id
  }
  default_cache_behavior {
    target_origin_id       = "archives"
    viewer_protocol_policy = "redirect-to-https"
    allowed_methods        = ["GET", "HEAD"]
    cached_methods         = ["GET", "HEAD"]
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
