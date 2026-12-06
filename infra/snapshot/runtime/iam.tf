data "aws_iam_policy_document" "ec2_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ec2.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "snapshot" {
  name               = "${local.short}-host"
  assume_role_policy = data.aws_iam_policy_document.ec2_assume.json
}
resource "aws_iam_role_policy_attachment" "ssm" {
  role       = aws_iam_role.snapshot.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}
resource "aws_iam_role_policy" "snapshot" {
  name = "${local.name}-runtime"
  role = aws_iam_role.snapshot.id
  policy = jsonencode({ Version = "2012-10-17", Statement = [
    { Effect = "Allow", Action = ["ssm:GetParameter"], Resource = aws_ssm_parameter.release.arn },
    { Effect = "Allow", Action = ["s3:GetObject"], Resource = "${local.foundation.archive_bucket_arn}/${var.archive_key}" },
    { Effect = "Allow", Action = ["kms:Decrypt"], Resource = local.foundation.archive_kms_key_arn },
    { Effect = "Allow", Action = ["ecr:GetAuthorizationToken"], Resource = "*" },
    { Effect = "Allow", Action = ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:BatchCheckLayerAvailability"], Resource = local.foundation.repository_arn },
    { Effect = "Allow", Action = ["logs:CreateLogStream", "logs:PutLogEvents", "logs:DescribeLogStreams"], Resource = "${trimsuffix(local.foundation.log_group_arn, ":*")}:*" },
    { Effect = "Allow", Action = ["cloudwatch:PutMetricData"], Resource = "*", Condition = { StringEquals = { "cloudwatch:namespace" = "Oxide/Snapshot" } } }
  ] })
}
resource "aws_iam_instance_profile" "snapshot" {
  name = "${local.name}-host"
  role = aws_iam_role.snapshot.name
}
