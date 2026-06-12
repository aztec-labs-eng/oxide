terraform {
  required_version = ">= 1.5.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.40, < 7.0"
    }
  }
}

data "aws_caller_identity" "current" {
  lifecycle {
    postcondition {
      condition     = self.account_id == var.account_id
      error_message = "Provider is assumed into account ${self.account_id} but module expects ${var.account_id}. Refusing to apply to the wrong account."
    }
  }
}

locals {
  default_tags = merge(
    {
      "oxide:env"        = var.env_name
      "oxide:managed-by" = "terraform"
      "oxide:repo"       = "aztec-labs-eng/oxide"
    },
    var.common_tags,
  )
}

# Account-wide baseline settings (default EBS encryption, the account-level S3 public-access block)
# are account-level provisioning, owned outside oxide-infra by whoever owns the account. A state
# that managed them keeps the live settings and merely forgets the resources.
removed {
  from = aws_ebs_encryption_by_default.this

  lifecycle {
    destroy = false
  }
}

removed {
  from = aws_s3_account_public_access_block.this

  lifecycle {
    destroy = false
  }
}

data "aws_iam_policy_document" "observability_trust" {
  count = var.observability_account_id == "" ? 0 : 1

  statement {
    sid     = "AssumeFromObservabilityAccount"
    actions = ["sts:AssumeRole"]
    principals {
      type        = "AWS"
      identifiers = ["arn:aws:iam::${var.observability_account_id}:root"]
    }
  }
}

resource "aws_iam_role" "observability_viewer" {
  count              = var.observability_account_id == "" ? 0 : 1
  name               = "CrossAccountObservabilityViewer"
  assume_role_policy = data.aws_iam_policy_document.observability_trust[0].json
  tags               = local.default_tags
}

resource "aws_iam_role_policy_attachment" "observability_viewer_readonly" {
  count      = var.observability_account_id == "" ? 0 : 1
  role       = aws_iam_role.observability_viewer[0].name
  policy_arn = "arn:aws:iam::aws:policy/CloudWatchReadOnlyAccess"
}
