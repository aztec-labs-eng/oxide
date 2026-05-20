locals {
  state_bucket_name = var.state_bucket_name != "" ? var.state_bucket_name : "oxide-tfstate-${var.account_id}"
}

provider "aws" {
  region = var.region

  # Belt-and-braces: also enforced by the postcondition inside oxide-account.
  allowed_account_ids = [var.account_id]

  default_tags {
    tags = module.account.default_tags
  }
}

module "account" {
  source     = "../modules/oxide-account"
  account_id = var.account_id
  env_name   = "dev"
  region     = var.region
}

# ---------- KMS key for state encryption ----------

data "aws_iam_policy_document" "tfstate_kms" {
  # checkov:skip=CKV_AWS_109:KMS key policies must grant kms:* to :root so IAM-based delegation works (AWS-documented pattern). Trust is bounded by the account boundary.
  # checkov:skip=CKV_AWS_111:Same as CKV_AWS_109 — the kms:* on :root is the canonical KMS key-policy idiom.
  # checkov:skip=CKV_AWS_356:Same as CKV_AWS_109 — resources="*" is required because the key policy is attached to the key itself.
  statement {
    sid     = "RootAdmin"
    actions = ["kms:*"]
    principals {
      type        = "AWS"
      identifiers = ["arn:aws:iam::${var.account_id}:root"]
    }
    resources = ["*"]
  }
}

resource "aws_kms_key" "tfstate" {
  description             = "Encrypts Terraform state for oxide.* envs"
  deletion_window_in_days = 30
  enable_key_rotation     = true
  policy                  = data.aws_iam_policy_document.tfstate_kms.json
}

resource "aws_kms_alias" "tfstate" {
  name          = var.kms_alias
  target_key_id = aws_kms_key.tfstate.key_id
}

# ---------- S3 state bucket ----------

# tfsec:ignore:aws-s3-enable-bucket-logging Access logging on the tfstate bucket would require a second log-destination bucket which itself would need logging — turtles all the way down. CloudTrail data events on the org cover S3 access for forensics; we keep this bucket logging-free by design.
resource "aws_s3_bucket" "tfstate" {
  bucket = local.state_bucket_name

  # Bucket name is durable; tearing it down requires explicit operator action.
  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_s3_bucket_versioning" "tfstate" {
  bucket = aws_s3_bucket.tfstate.id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "tfstate" {
  bucket = aws_s3_bucket.tfstate.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = aws_kms_key.tfstate.arn
    }
    bucket_key_enabled = true
  }
}

resource "aws_s3_bucket_public_access_block" "tfstate" {
  bucket                  = aws_s3_bucket.tfstate.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "tfstate" {
  bucket = aws_s3_bucket.tfstate.id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

# ---------- DynamoDB lock table ----------

resource "aws_dynamodb_table" "tfstate_locks" {
  # checkov:skip=CKV_AWS_119:Lock table holds ephemeral lock-id markers, not data. Default AWS-owned key encryption is sufficient; the CMK overhead would obscure the simple-by-design lock contract.
  name         = var.lock_table_name
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "LockID"

  attribute {
    name = "LockID"
    type = "S"
  }

  point_in_time_recovery {
    enabled = true
  }

  server_side_encryption {
    enabled = true
  }

  lifecycle {
    prevent_destroy = true
  }
}
