data "aws_caller_identity" "current" {}

data "aws_iam_policy_document" "lambda_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}
data "aws_iam_policy_document" "ec2_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ec2.amazonaws.com"]
    }
  }
}
data "aws_iam_policy_document" "proxy_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["rds.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "gateway" {
  name               = "${local.short}-gateway"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
}
resource "aws_iam_role_policy_attachment" "gateway_vpc" {
  role       = aws_iam_role.gateway.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole"
}
resource "aws_iam_role_policy" "gateway_secrets" {
  name = "${local.name}-gateway-secrets"
  role = aws_iam_role.gateway.id
  policy = jsonencode({ Version = "2012-10-17", Statement = [
    { Effect = "Allow", Action = ["secretsmanager:GetSecretValue"], Resource = [for k in ["db-url", "valkey-url", "circuit-key", "l1-rpc-url"] : local.foundation.secret_arns[k]] },
    { Effect = "Allow", Action = ["kms:Decrypt"], Resource = [local.foundation.secrets_kms_key_arn, local.foundation.shared_secrets_kms_key_arn] },
    { Effect = "Allow", Action = ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer"], Resource = local.foundation.repository_arn }
  ] })
}

resource "aws_iam_role" "origin_authorizer" {
  name               = "${local.short}-origin-authorizer"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
}
resource "aws_iam_role_policy_attachment" "origin_authorizer_logs" {
  role       = aws_iam_role.origin_authorizer.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role" "db_proxy" {
  name               = "${local.short}-db-proxy"
  assume_role_policy = data.aws_iam_policy_document.proxy_assume.json
}
resource "aws_iam_role_policy" "db_proxy_secret" {
  name = "${local.name}-db-proxy-secret"
  role = aws_iam_role.db_proxy.id
  policy = jsonencode({ Version = "2012-10-17", Statement = [
    { Effect = "Allow", Action = ["secretsmanager:GetSecretValue"], Resource = local.foundation.secret_arns["db-app"] },
    { Effect = "Allow", Action = ["kms:Decrypt"], Resource = local.foundation.secrets_kms_key_arn }
  ] })
}

resource "aws_iam_role" "watcher" {
  name               = "${local.short}-watcher"
  assume_role_policy = data.aws_iam_policy_document.ec2_assume.json
}
resource "aws_iam_role_policy_attachment" "watcher_ssm" {
  role       = aws_iam_role.watcher.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}
resource "aws_iam_role_policy" "watcher" {
  name = "${local.name}-watcher-runtime"
  role = aws_iam_role.watcher.id
  policy = jsonencode({ Version = "2012-10-17", Statement = [
    { Effect = "Allow", Action = ["secretsmanager:GetSecretValue"], Resource = [for k in ["db-url", "l1-rpc-url", "aztec-node-api-key", "l2-account-secret", "l2-account-salt"] : local.foundation.secret_arns[k]] },
    { Effect = "Allow", Action = ["ssm:GetParameter"], Resource = [
      "arn:aws:ssm:${var.aws_region}:${data.aws_caller_identity.current.account_id}:parameter${var.aztec_node_url_parameter}",
      "arn:aws:ssm:${var.aws_region}:${data.aws_caller_identity.current.account_id}:parameter${var.sdn_url_parameter}",
      aws_ssm_parameter.watcher_release.arn
    ] },
    { Effect = "Allow", Action = ["kms:Decrypt"], Resource = [local.foundation.secrets_kms_key_arn, local.foundation.shared_secrets_kms_key_arn] },
    { Effect = "Allow", Action = ["ecr:GetAuthorizationToken"], Resource = "*" },
    { Effect = "Allow", Action = ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:BatchCheckLayerAvailability"], Resource = local.foundation.repository_arn },
    { Effect = "Allow", Action = ["logs:CreateLogStream", "logs:PutLogEvents", "logs:DescribeLogStreams"], Resource = "${local.foundation.log_group_arns.watcher}:*" },
    { Effect = "Allow", Action = ["cloudwatch:PutMetricData"], Resource = "*", Condition = { StringEquals = { "cloudwatch:namespace" = "Oxide/Resolver" } } }
  ] })
}
resource "aws_iam_instance_profile" "watcher" {
  name = "${local.name}-watcher"
  role = aws_iam_role.watcher.name
}
