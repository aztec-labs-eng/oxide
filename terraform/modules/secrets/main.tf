terraform {
  required_version = ">= 1.5.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.40, < 7.0"
    }
  }
}

# Secrets Manager wrapper. Single secret per module call — secret lifecycles
# (rotation cadence, access policy, recovery window) tend to differ enough
# that a map input ends up with `for_each` workarounds.
#
# We deliberately do NOT manage the secret VALUE here. The value is set
# out-of-band (`aws secretsmanager put-secret-value`) so plain-text secret
# material never lands in Terraform state or plan output. The module owns
# the metadata (name, description, KMS key, recovery window, replication,
# tags); the operator owns the contents.

resource "aws_secretsmanager_secret" "this" {
  # checkov:skip=CKV2_AWS_57:Deployer keys are rotated by operator scripts, not by AWS-managed rotation lambdas (rotation function would need to know how to mint a funded L1 EOA — not a Secrets-Manager-native concern).
  name        = var.name
  description = var.description
  kms_key_id  = var.kms_key_arn == "" ? null : var.kms_key_arn

  recovery_window_in_days        = var.recovery_window_in_days
  force_overwrite_replica_secret = false

  dynamic "replica" {
    for_each = toset(var.replica_regions)
    content {
      region     = replica.value
      kms_key_id = var.replica_kms_key_arns[replica.value]
    }
  }

  tags = var.tags

  lifecycle {
    # Recovery window of 0 means "delete immediately on destroy". That's a
    # foot-gun for shared secrets (deployer keys, npm tokens). If you really
    # want immediate destroy, set recovery_window_in_days = 0 explicitly and
    # know what you're doing.
    precondition {
      condition     = var.recovery_window_in_days == 0 || var.recovery_window_in_days >= 7
      error_message = "recovery_window_in_days must be 0 (immediate destroy, use only for ephemeral secrets) or >= 7 (AWS minimum for scheduled deletion)."
    }
  }
}

# Optional resource-based policy — restricts WHICH principals can read the
# secret. Defaults to "none" (relies on identity-based IAM); pass a list of
# principal ARNs to lock the secret down further.
data "aws_iam_policy_document" "resource_policy" {
  count = length(var.allowed_reader_arns) > 0 ? 1 : 0

  statement {
    # checkov:skip=CKV_AWS_108:Resource-based policy is attached to a single secret via aws_secretsmanager_secret_policy, so resources="*" expands to "this secret only" — the canonical Secrets-Manager-resource-policy idiom.
    # checkov:skip=CKV_AWS_356:Same as CKV_AWS_108 — the policy is scoped by attachment, not by Resource.
    sid    = "OxideAllowReaders"
    effect = "Allow"
    actions = [
      "secretsmanager:GetSecretValue",
      "secretsmanager:DescribeSecret",
    ]
    resources = ["*"]
    principals {
      type        = "AWS"
      identifiers = var.allowed_reader_arns
    }
  }
}

resource "aws_secretsmanager_secret_policy" "this" {
  count      = length(var.allowed_reader_arns) > 0 ? 1 : 0
  secret_arn = aws_secretsmanager_secret.this.arn
  policy     = data.aws_iam_policy_document.resource_policy[0].json
}
