data "aws_caller_identity" "current" {}

data "aws_iam_policy_document" "ec2_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ec2.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "relayer" {
  name               = "${local.short}-host"
  assume_role_policy = data.aws_iam_policy_document.ec2_assume.json
}
resource "aws_iam_role_policy_attachment" "ssm" {
  role       = aws_iam_role.relayer.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}
resource "aws_iam_role_policy" "relayer" {
  name = "${local.name}-runtime"
  role = aws_iam_role.relayer.id
  policy = jsonencode({ Version = "2012-10-17", Statement = [
    { Effect = "Allow", Action = ["ssm:GetParameter"], Resource = [
      aws_ssm_parameter.release.arn,
      "arn:aws:ssm:${var.aws_region}:${data.aws_caller_identity.current.account_id}:parameter/oxide/${var.environment}/deploy/AZTEC_NODE_URL"
    ] },
    { Effect = "Allow", Action = ["secretsmanager:GetSecretValue"], Resource = values(local.foundation.secret_arns) },
    { Effect = "Allow", Action = ["kms:Decrypt"], Resource = [local.foundation.secrets_kms_key_arn, local.foundation.shared_secrets_kms_key_arn] },
    { Effect = "Allow", Action = ["s3:GetObject"], Resource = [for ref in values(var.receipts) : "arn:aws:s3:::${var.catalog_bucket}/${ref.path}"] },
    { Effect = "Allow", Action = ["kms:Decrypt"], Resource = var.catalog_kms_key_arn, Condition = { StringEquals = { "kms:ViaService" = "s3.${var.aws_region}.amazonaws.com" } } },
    { Effect = "Allow", Action = ["ecr:GetAuthorizationToken"], Resource = "*" },
    { Effect = "Allow", Action = ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:BatchCheckLayerAvailability"], Resource = local.foundation.repository_arn },
    { Effect = "Allow", Action = ["logs:CreateLogStream", "logs:PutLogEvents", "logs:DescribeLogStreams"], Resource = "${trimsuffix(local.foundation.log_group_arn, ":*")}:*" },
    { Effect = "Allow", Action = ["cloudwatch:PutMetricData"], Resource = "*", Condition = { StringEquals = { "cloudwatch:namespace" = "Oxide/Relayer" } } }
  ] })
}
resource "aws_iam_instance_profile" "relayer" {
  name = "${local.name}-host"
  role = aws_iam_role.relayer.name
}
