data "aws_caller_identity" "current" {}

# The role, its SSM attachment and the instance profile live in the foundation. This policy names the L2 parameters
# the runtime selects, so it follows the runtime.
resource "aws_iam_role_policy" "watcher" {
  name = "${local.name}-watcher-runtime"
  role = local.foundation.watcher_role_id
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
