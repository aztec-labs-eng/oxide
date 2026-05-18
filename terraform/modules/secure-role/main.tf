terraform {
  required_version = ">= 1.5.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.40, < 7.0"
    }
  }
}

# secure-role is a thin convention wrapper around `aws_iam_role`:
#  - Names the role `oxide-<key>` so a single `aws iam list-roles` filter
#    surfaces everything this codebase owns.
#  - Defaults `max_session_duration` to 1h; longer sessions need a reason.
#  - Validates inline policies at plan time against the same `*` action /
#    `*:*` resource rules that the conftest bundle enforces — the wrapper
#    catches misuse before plan, the bundle catches hand-rolled
#    `aws_iam_role_policy` resources elsewhere.
#
# Substantive policy authoring lives in the consumer module. This wrapper
# does not try to abstract IAM JSON — it just guarantees the surface around
# it is consistent.

locals {
  # Flatten every (role_key, policy_name, statement) tuple so we can validate
  # each one independently without nested conditionals.
  flat_statements = flatten([
    for policy_name, policy_doc in var.inline_policies : [
      for idx, stmt in jsondecode(policy_doc).Statement : {
        policy_name    = policy_name
        index          = idx
        actions        = try(tolist(stmt.Action), [tostring(stmt.Action)])
        resources      = try(tolist(stmt.Resource), [tostring(stmt.Resource)])
        has_condition  = try(length(keys(stmt.Condition)) > 0, false)
        condition_skip = try(stmt.Sid, "") == "OxideAllowMissingCondition"
        wildcard_skip  = try(stmt.Sid, "") == "OxideAllowWildcardAction"
      }
    ]
  ])

  wildcard_action_violations = [
    for s in local.flat_statements :
    "${s.policy_name}[${s.index}]"
    if !s.wildcard_skip && length([for a in s.actions : a if a == "*" || can(regex(":\\*$", a))]) > 0
  ]

  wildcard_resource_violations = [
    for s in local.flat_statements :
    "${s.policy_name}[${s.index}]"
    if !s.wildcard_skip && contains(s.resources, "*")
  ]

  missing_condition_violations = [
    for s in local.flat_statements :
    "${s.policy_name}[${s.index}]"
    if !s.has_condition && !s.condition_skip
  ]
}

resource "aws_iam_role" "this" {
  name                 = "oxide-${var.name}"
  description          = var.description
  assume_role_policy   = var.trust_policy_json
  max_session_duration = var.max_session_seconds
  tags                 = var.tags

  lifecycle {
    precondition {
      condition     = length(local.wildcard_action_violations) == 0
      error_message = "secure-role: wildcard action (`*` or `service:*`) in policies: ${join(", ", local.wildcard_action_violations)}. Replace with explicit actions, or set Sid=\"OxideAllowWildcardAction\" with a justification comment."
    }
    precondition {
      condition     = length(local.wildcard_resource_violations) == 0
      error_message = "secure-role: wildcard Resource (`*`) in policies: ${join(", ", local.wildcard_resource_violations)}. Scope to specific ARNs, or set Sid=\"OxideAllowWildcardAction\" with a justification comment."
    }
    precondition {
      condition     = length(local.missing_condition_violations) == 0
      error_message = "secure-role: statements with no Condition block: ${join(", ", local.missing_condition_violations)}. Add a Condition (e.g. aws:SourceArn, aws:PrincipalAccount), or set Sid=\"OxideAllowMissingCondition\" with a justification comment."
    }
  }
}

resource "aws_iam_role_policy" "inline" {
  for_each = var.inline_policies

  role   = aws_iam_role.this.name
  name   = each.key
  policy = each.value
}

resource "aws_iam_role_policy_attachment" "managed" {
  for_each = toset(var.managed_policy_arns)

  role       = aws_iam_role.this.name
  policy_arn = each.value
}
