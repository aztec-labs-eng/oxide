terraform {
  required_version = ">= 1.5.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.40, < 7.0"
    }
  }
}

# The permissions boundary on a deploy role. Two statements: a service ceiling the caller supplies,
# and a Deny on IAM and organizations that every deployable shares.
#
# The Deny is the security control, so it lives here and nowhere else. Copied per tree it would drift
# — three boundaries, one edited, nothing to notice. The ceiling genuinely differs per tree: the
# protocol runs a fleet, the resolver runs a database and a function, the relayer runs one host.

data "aws_iam_policy_document" "this" {
  statement {
    sid       = "DeployServiceCeiling"
    effect    = "Allow"
    actions   = var.ceiling_actions
    resources = ["*"]
  }

  # A deploy role that can write IAM can widen itself. Role and policy creation stay with the
  # hand-applied bootstrap; the deploy consumes what the bootstrap minted.
  statement {
    sid    = "DenyIamAndOrgWrites"
    effect = "Deny"
    actions = [
      "iam:CreateRole",
      "iam:DeleteRole",
      "iam:UpdateRole",
      "iam:UpdateAssumeRolePolicy",
      "iam:AttachRolePolicy",
      "iam:DetachRolePolicy",
      "iam:PutRolePolicy",
      "iam:DeleteRolePolicy",
      "iam:PutRolePermissionsBoundary",
      "iam:DeleteRolePermissionsBoundary",
      "iam:CreatePolicy",
      "iam:DeletePolicy",
      "iam:CreatePolicyVersion",
      "iam:DeletePolicyVersion",
      "iam:CreateUser",
      "iam:DeleteUser",
      "iam:CreateAccessKey",
      "iam:PutUserPolicy",
      "iam:AttachUserPolicy",
      "iam:CreateInstanceProfile",
      "iam:DeleteInstanceProfile",
      "iam:AddRoleToInstanceProfile",
      "iam:RemoveRoleFromInstanceProfile",
      "iam:CreateOpenIDConnectProvider",
      "iam:DeleteOpenIDConnectProvider",
      "organizations:*",
      "account:*",
    ]
    resources = ["*"]
  }
}

resource "aws_iam_policy" "this" {
  name        = var.name
  description = "Permissions boundary for the ${var.deployable} deploy role. Caps effective permissions and denies IAM mutation."
  policy      = data.aws_iam_policy_document.this.json
}
