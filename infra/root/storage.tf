resource "aws_kms_key" "state" {
  description             = "Oxide POC ${var.environment} resolver, relayer, and TEE Terraform state encryption"
  deletion_window_in_days = 30
  enable_key_rotation     = true
}

resource "aws_kms_alias" "state" {
  name          = "alias/${local.root_resource_prefix}-state-${var.environment}"
  target_key_id = aws_kms_key.state.key_id
}

resource "aws_kms_key" "etherplan" {
  description             = "Oxide POC ${var.environment} Etherplan plan and journal encryption"
  deletion_window_in_days = 30
  enable_key_rotation     = true
}

resource "aws_kms_alias" "etherplan" {
  name          = "alias/${local.root_resource_prefix}-etherplan-${var.environment}"
  target_key_id = aws_kms_key.etherplan.key_id
}

resource "aws_kms_key" "releases" {
  description             = "Oxide POC ${var.environment} private releases and public manifest encryption"
  deletion_window_in_days = 30
  enable_key_rotation     = true
}

resource "aws_kms_alias" "releases" {
  name          = "alias/${local.root_resource_prefix}-releases-${var.environment}"
  target_key_id = aws_kms_key.releases.key_id
}

locals {
  bucket_kms_key_arns = {
    resolver        = aws_kms_key.state.arn
    relayer         = aws_kms_key.state.arn
    tee             = aws_kms_key.state.arn
    observer        = aws_kms_key.state.arn
    log-forwarder   = aws_kms_key.state.arn
    public-registry = aws_kms_key.state.arn
    etherplan       = aws_kms_key.etherplan.arn
    releases        = aws_kms_key.releases.arn
  }
}

resource "aws_s3_bucket" "this" {
  for_each      = local.bucket_names
  bucket        = each.value
  force_destroy = false

  tags = {
    Purpose = each.key
  }

  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_s3_bucket_public_access_block" "this" {
  for_each                = aws_s3_bucket.this
  bucket                  = each.value.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "this" {
  for_each = aws_s3_bucket.this
  bucket   = each.value.id

  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_versioning" "this" {
  for_each = aws_s3_bucket.this
  bucket   = each.value.id

  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "this" {
  for_each = aws_s3_bucket.this
  bucket   = each.value.id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = local.bucket_kms_key_arns[each.key]
    }
    bucket_key_enabled = true
  }
}

resource "aws_s3_bucket_policy" "private" {
  for_each = { for key, bucket in aws_s3_bucket.this : key => bucket if key != "releases" }
  bucket   = each.value.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "DenyInsecureTransport"
      Effect    = "Deny"
      Principal = "*"
      Action    = "s3:*"
      Resource  = [each.value.arn, "${each.value.arn}/*"]
      Condition = { Bool = { "aws:SecureTransport" = "false" } }
    }]
  })
}

resource "aws_dynamodb_table" "etherplan" {
  name                        = "${local.root_resource_prefix}-etherplan-${var.environment}"
  billing_mode                = "PAY_PER_REQUEST"
  hash_key                    = "PK"
  range_key                   = "SK"
  deletion_protection_enabled = true

  attribute {
    name = "PK"
    type = "S"
  }
  attribute {
    name = "SK"
    type = "S"
  }
  point_in_time_recovery {
    enabled = true
  }
  server_side_encryption {
    enabled = true
  }
}
