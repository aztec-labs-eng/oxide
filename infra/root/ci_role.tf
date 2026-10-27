locals {
  ci_role_enabled         = try(local.env.ciRoleEnabled, true)
  github_repository_owner = "aztec-labs-eng"
  github_repository_name  = "oxide"
  github_repository_id    = "1206893493"
}

data "aws_iam_policy_document" "ci_assume_role" {
  statement {
    sid     = "GitHubActionsMainEnvironment"
    actions = ["sts:AssumeRoleWithWebIdentity"]

    principals {
      type        = "Federated"
      identifiers = ["arn:aws:iam::${local.expected_account_id}:oidc-provider/token.actions.githubusercontent.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:sub"
      values   = ["repo:${local.github_repository_owner}/${local.github_repository_name}:environment:${var.environment}"]
    }

    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:repository_id"
      values   = [local.github_repository_id]
    }

    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:ref"
      values   = try(local.env.ciAllowedRefs, ["refs/heads/main"])
    }
  }
}

resource "aws_iam_role" "ci" {
  count                = local.ci_role_enabled ? 1 : 0
  name                 = "${local.root_resource_prefix}-ci-${var.environment}"
  description          = "Oxide POC GitHub Actions deployment in ${var.environment}"
  assume_role_policy   = data.aws_iam_policy_document.ci_assume_role.json
  max_session_duration = 21600
}

moved {
  from = aws_iam_role.ci
  to   = aws_iam_role.ci[0]
}

# The coordinated deployment creates IAM, network, compute, storage, and DNS
# resources. Its trust policy limits this broad deployment permission to the
# reviewed repository, the profile's ciAllowedRefs (main when unset), and the
# matching GitHub environment.
resource "aws_iam_role_policy_attachment" "ci_deployment" {
  count      = local.ci_role_enabled ? 1 : 0
  role       = aws_iam_role.ci[0].name
  policy_arn = "arn:aws:iam::aws:policy/AdministratorAccess"
}

moved {
  from = aws_iam_role_policy_attachment.ci_deployment
  to   = aws_iam_role_policy_attachment.ci_deployment[0]
}
