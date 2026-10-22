terraform {
  required_version = ">= 1.5.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.40, < 7.0"
    }
  }
}

locals {
  name                 = "oxide-l1-observer-${var.deployment_env_name}"
  log_group            = "/aws/lambda/${local.name}"
  state_parameter_name = "${var.ssm_prefix}/runtime/l1-observer/state"
}

data "aws_iam_policy_document" "trust" {
  statement {
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "execution" {
  name               = local.name
  description        = "Execution role for the Oxide L1 observer."
  assume_role_policy = data.aws_iam_policy_document.trust.json
  tags               = var.tags
}

data "aws_iam_policy_document" "execution" {
  statement {
    sid       = "Logs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["arn:aws:logs:${var.region}:${var.account_id}:log-group:${local.log_group}:*"]
  }

  statement {
    sid = "VpcEnis"
    actions = [
      "ec2:CreateNetworkInterface",
      "ec2:DescribeNetworkInterfaces",
      "ec2:DeleteNetworkInterface",
      "ec2:AssignPrivateIpAddresses",
      "ec2:UnassignPrivateIpAddresses",
    ]
    resources = ["*"]
  }

  statement {
    sid       = "ReadL1Rpc"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = [var.l1_rpc_secret_arn]
  }

  statement {
    sid       = "EventState"
    actions   = ["ssm:GetParameter", "ssm:PutParameter"]
    resources = [aws_ssm_parameter.event_state.arn]
  }

  statement {
    sid     = "ReadAztecNodeUrl"
    actions = ["ssm:GetParameter"]
    resources = [
      "arn:aws:ssm:${var.region}:${var.account_id}:parameter${var.ssm_prefix}/deploy/AZTEC_NODE_URL",
      "arn:aws:ssm:${var.region}:${var.account_id}:parameter${var.ssm_prefix}/deploy/l2/*/L2_AZTEC_NODE_URL",
    ]
  }

  statement {
    sid       = "ReadAztecNodeApiKey"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = [var.aztec_node_api_key_secret_arn]
  }

  statement {
    sid       = "SipaSweepState"
    actions   = ["s3:GetObject", "s3:PutObject"]
    resources = ["${module.sipa_state_bucket.arn}/*"]
  }

  # Without ListBucket, S3 answers 403 for a missing key, and the Lambda cannot tell a first run from a denied one.
  statement {
    sid       = "SipaSweepStateList"
    actions   = ["s3:ListBucket"]
    resources = [module.sipa_state_bucket.arn]
    condition {
      test     = "StringLike"
      variable = "s3:prefix"
      values   = ["l1-observer/*"]
    }
  }

  statement {
    sid       = "SipaSweepStateKey"
    actions   = ["kms:Decrypt", "kms:GenerateDataKey"]
    resources = [var.kms_key_arn]
    condition {
      test     = "StringEquals"
      variable = "kms:ViaService"
      values   = ["s3.${var.region}.amazonaws.com"]
    }
  }

  statement {
    sid       = "DecryptL1Rpc"
    actions   = ["kms:Decrypt"]
    resources = [var.kms_key_arn]
    condition {
      test     = "StringEquals"
      variable = "kms:ViaService"
      values   = ["secretsmanager.${var.region}.amazonaws.com"]
    }
  }

  statement {
    sid       = "DecryptEnvironment"
    actions   = ["kms:Decrypt"]
    resources = [var.kms_key_arn]
    condition {
      test     = "StringEquals"
      variable = "kms:ViaService"
      values   = ["lambda.${var.region}.amazonaws.com"]
    }
  }
}

resource "aws_iam_role_policy" "execution" {
  name   = "execution"
  role   = aws_iam_role.execution.id
  policy = data.aws_iam_policy_document.execution.json
}

resource "aws_security_group" "this" {
  name        = local.name
  description = "Oxide L1 observer Lambda egress."
  vpc_id      = var.vpc_id
  tags        = var.tags
}

resource "aws_vpc_security_group_egress_rule" "all" {
  security_group_id = aws_security_group.this.id
  description       = "L1 RPC, manifest, Secrets Manager, and OpenTelemetry collector."
  ip_protocol       = "-1"
  cidr_ipv4         = "0.0.0.0/0"
}

resource "aws_cloudwatch_log_group" "this" {
  name              = local.log_group
  retention_in_days = var.log_retention_days
  tags              = var.tags
}

# The SIPA sweep check keeps its open rows in one JSON object here. A row outlives the L2 payload window
# of its broadcast, so the object is the only record of which SIPAs a sweep was broadcast for.
module "sipa_state_bucket" {
  source      = "../secure-bucket"
  name        = "oxide-l1-observer-state-${var.deployment_env_name}-${var.account_id}"
  kms_key_arn = var.kms_key_arn
}

resource "aws_ssm_parameter" "event_state" {
  name        = local.state_parameter_name
  description = "Finalized L1 event cursor and cumulative protocol totals for the L1 observer."
  type        = "String"
  tier        = "Intelligent-Tiering"
  value       = jsonencode({ schemaVersion = 1 })
  tags        = var.tags

  lifecycle {
    ignore_changes = [value]
  }
}
