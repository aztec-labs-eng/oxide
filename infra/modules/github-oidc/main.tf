terraform {
  required_version = ">= 1.5.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.40, < 7.0"
    }
  }
}

# Postcondition asserts the assumed account matches var.account_id at plan
# time. tflint considers postcondition-only data sources unused because
# nothing references .account_id downstream.
# tflint-ignore: terraform_unused_declarations
data "aws_caller_identity" "current" {
  lifecycle {
    postcondition {
      condition     = self.account_id == var.account_id
      error_message = "Provider is assumed into account ${self.account_id} but module expects ${var.account_id}."
    }
  }
}

locals {
  # Reject any subject pattern that ends with a bare ":*" — that's the
  # foot-gun (any-branch / any-environment) we want to keep out of the codebase.
  invalid_patterns = flatten([
    for name, spec in var.roles : [
      for p in spec.subject_patterns :
      "${name}: ${p}" if endswith(p, ":*")
    ]
  ])
}

# The GitHub OIDC provider itself is an account-level singleton this module never creates —
# account-level provisioning happens outside oxide-infra. A state that managed one keeps the live
# resource and merely forgets it.
removed {
  from = aws_iam_openid_connect_provider.github

  lifecycle {
    destroy = false
  }
}

# ---------- Per-pipeline roles ----------

data "aws_iam_policy_document" "trust" {
  for_each = var.roles

  lifecycle {
    precondition {
      condition     = length(local.invalid_patterns) == 0
      error_message = "Refusing to mint an OIDC trust policy with a wildcard-tail subject pattern. Offenders: ${join("; ", local.invalid_patterns)}. Scope to a specific branch/tag/environment/workflow."
    }
  }

  statement {
    sid     = "AssumeFromGitHubActions"
    effect  = "Allow"
    actions = ["sts:AssumeRoleWithWebIdentity"]

    principals {
      type        = "Federated"
      identifiers = [var.provider_arn]
    }

    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }

    condition {
      test     = "StringLike"
      variable = "token.actions.githubusercontent.com:sub"
      values   = each.value.subject_patterns
    }
  }
}

resource "aws_iam_role" "this" {
  for_each = var.roles

  name                 = "oxide-${each.key}"
  description          = each.value.description
  assume_role_policy   = data.aws_iam_policy_document.trust[each.key].json
  max_session_duration = each.value.max_session_seconds
  # Optional permissions boundary. Null (the default) leaves the role unbounded,
  # as the read-only CI roles are; the scoped deploy role passes its boundary ARN.
  permissions_boundary = each.value.permissions_boundary
}

resource "aws_iam_role_policy_attachment" "managed" {
  for_each = {
    for pair in flatten([
      for role_key, spec in var.roles : [
        for arn in spec.managed_policy_arns : {
          key        = "${role_key}:${arn}"
          role_key   = role_key
          policy_arn = arn
        }
      ]
    ]) : pair.key => pair
  }

  role       = aws_iam_role.this[each.value.role_key].name
  policy_arn = each.value.policy_arn
}

resource "aws_iam_role_policy" "inline" {
  for_each = {
    for pair in flatten([
      for role_key, spec in var.roles : [
        for policy_name, policy_doc in spec.inline_policies : {
          key      = "${role_key}:${policy_name}"
          role_key = role_key
          name     = policy_name
          policy   = policy_doc
        }
      ]
    ]) : pair.key => pair
  }

  role   = aws_iam_role.this[each.value.role_key].name
  name   = each.value.name
  policy = each.value.policy
}
