data "aws_iam_policy_document" "ec2_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ec2.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "host" {
  name               = "${var.name}-${var.release.id}-host"
  assume_role_policy = data.aws_iam_policy_document.ec2_assume.json
}

resource "aws_iam_instance_profile" "host" {
  name = aws_iam_role.host.name
  role = aws_iam_role.host.name
}

# The host cannot write the identity registry, approve PCR0, or sign L1/L2
# registration transactions. EIF reads are limited to its exact key.
# Manifest and bundle reads are limited to their exact S3 object versions.
data "aws_iam_policy_document" "host" {
  statement {
    sid       = "ReadPinnedEif"
    actions   = ["s3:GetObject"]
    resources = ["arn:aws:s3:::${var.release.manifest_bucket}/${var.release.eif_object_key}"]
  }

  statement {
    sid       = "ReadPinnedManifest"
    actions   = ["s3:GetObjectVersion"]
    resources = ["arn:aws:s3:::${var.release.manifest_bucket}/${var.release.manifest_key}"]
    condition {
      test     = "StringEquals"
      variable = "s3:VersionId"
      values   = [var.release.manifest_version_id]
    }
  }

  statement {
    sid       = "ReadPinnedHostRuntime"
    actions   = ["s3:GetObjectVersion"]
    resources = ["arn:aws:s3:::${var.release.host_runtime_bundle.bucket}/${var.release.host_runtime_bundle.key}"]
    condition {
      test     = "StringEquals"
      variable = "s3:VersionId"
      values   = [var.release.host_runtime_bundle.version_id]
    }
  }

  statement {
    sid       = "ReadPinnedProxy"
    actions   = ["s3:GetObjectVersion"]
    resources = ["arn:aws:s3:::${var.release.proxy_bundle.bucket}/${var.release.proxy_bundle.key}"]
    condition {
      test     = "StringEquals"
      variable = "s3:VersionId"
      values   = [var.release.proxy_bundle.version_id]
    }
  }

  dynamic "statement" {
    for_each = var.artifact_kms_key_arn == null ? [] : [var.artifact_kms_key_arn]
    content {
      sid       = "DecryptReleaseArtifacts"
      actions   = ["kms:Decrypt"]
      resources = [statement.value]
      condition {
        test     = "StringEquals"
        variable = "kms:ViaService"
        values   = ["s3.${data.aws_region.current.region}.amazonaws.com"]
      }
    }
  }

  statement {
    sid       = "WriteHostLogs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.host.arn}:*"]
  }
}

data "aws_region" "current" {}

resource "aws_iam_role_policy" "host" {
  role   = aws_iam_role.host.id
  policy = data.aws_iam_policy_document.host.json
}

resource "aws_iam_role_policy_attachment" "ssm" {
  role       = aws_iam_role.host.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}
