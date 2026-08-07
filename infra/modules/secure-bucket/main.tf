terraform {
  required_version = ">= 1.5.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.40, < 7.0"
    }
  }
}

# secure-bucket wraps `aws_s3_bucket` with the four ancillary resources we
# require for every new bucket: versioning, server-side encryption with a
# caller-supplied KMS key, public-access block (all four toggles on), and
# BucketOwnerEnforced ownership. Access logging is optional but on by default
# when `log_bucket_name` is set.
#
# This module deliberately has no opt-out for the public-access block. The
# one bucket that needs to serve public content (the deployment env registry) sits
# behind CloudFront with an Origin Access Control identity, so the S3
# bucket itself stays private.

resource "aws_s3_bucket" "this" {
  bucket = var.name
  tags   = var.tags

  lifecycle {
    # Every secure bucket holds durable state a stray `terraform destroy` should
    # not take out — Terraform state, the deployment env registry, built UI assets — and S3
    # bucket names are non-recyclable for 24h after deletion. Decommissioning one
    # is deliberate: remove this guard, then destroy. prevent_destroy can't be
    # variable-driven, so it's uniform across every consumer.
    prevent_destroy = true
  }
}

resource "aws_s3_bucket_versioning" "this" {
  bucket = aws_s3_bucket.this.id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "this" {
  bucket = aws_s3_bucket.this.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = var.kms_key_arn
    }
    bucket_key_enabled = true
  }
}

resource "aws_s3_bucket_public_access_block" "this" {
  bucket                  = aws_s3_bucket.this.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "this" {
  bucket = aws_s3_bucket.this.id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_logging" "this" {
  count = var.log_bucket_name == "" ? 0 : 1

  bucket        = aws_s3_bucket.this.id
  target_bucket = var.log_bucket_name
  target_prefix = var.log_prefix == "" ? "${var.name}/" : var.log_prefix
}
