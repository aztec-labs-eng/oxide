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
    { Effect = "Allow", Action = ["secretsmanager:GetSecretValue"], Resource = [for k in ["db-url", "valkey-url", "circuit-key", "l1-rpc-url"] : local.secret_arns[k]] },
    { Effect = "Allow", Action = ["kms:Decrypt"], Resource = [aws_kms_key.secrets.arn, data.aws_kms_key.shared_secrets.arn] },
    { Effect = "Allow", Action = ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer"], Resource = data.aws_ecr_repository.resolver.arn }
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
    { Effect = "Allow", Action = ["secretsmanager:GetSecretValue"], Resource = aws_secretsmanager_secret.resolver["db-app"].arn },
    { Effect = "Allow", Action = ["kms:Decrypt"], Resource = aws_kms_key.secrets.arn }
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
# The watcher's inline policy names its L2 parameters, which the runtime selects; the runtime attaches it.
resource "aws_iam_instance_profile" "watcher" {
  name = "${local.name}-watcher"
  role = aws_iam_role.watcher.name
}
