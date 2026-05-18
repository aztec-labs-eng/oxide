package terraform.iam

# Conftest policies for `terraform show -json` output. Catch the IAM
# foot-guns the secure-role wrapper blocks, but applied across every
# `aws_iam_role_policy` and `aws_iam_policy` in the plan — so a
# hand-rolled resource that skips secure-role still fails the gate.
#
# Statements can opt out via Sid:
#   "OxideAllowWildcardAction" — wildcard action or `*` resource allowed
#   "OxideAllowMissingCondition" — no Condition block required
# The Sid is the artifact that documents *why* the relaxation is acceptable
# in code review.

import rego.v1

# ---------- collected policy documents ----------

policy_docs contains {"address": addr, "doc": doc} if {
	some change in input.resource_changes
	change.type in {"aws_iam_role_policy", "aws_iam_policy", "aws_iam_user_policy", "aws_iam_group_policy"}
	not "delete" in change.change.actions
	addr := change.address
	doc := change.change.after.policy
}

# ---------- helpers ----------

statements_of(doc) := result if {
	parsed := json.unmarshal(doc)
	is_array(parsed.Statement)
	result := parsed.Statement
}

statements_of(doc) := result if {
	parsed := json.unmarshal(doc)
	not is_array(parsed.Statement)
	result := [parsed.Statement]
}

actions_of(stmt) := result if {
	is_array(stmt.Action)
	result := stmt.Action
}

actions_of(stmt) := result if {
	not is_array(stmt.Action)
	result := [stmt.Action]
}

resources_of(stmt) := result if {
	is_array(stmt.Resource)
	result := stmt.Resource
}

resources_of(stmt) := result if {
	not is_array(stmt.Resource)
	result := [stmt.Resource]
}

is_wildcard_action(action) if action == "*"

is_wildcard_action(action) if endswith(action, ":*")

# ---------- rules ----------

deny contains msg if {
	some pd in policy_docs
	some i, stmt in statements_of(pd.doc)
	stmt.Effect == "Allow"
	object.get(stmt, "Sid", "") != "OxideAllowWildcardAction"
	some action in actions_of(stmt)
	is_wildcard_action(action)
	msg := sprintf("%s statement[%d] (Sid=%q) allows wildcard action %q. Use explicit actions or set Sid=\"OxideAllowWildcardAction\" with a justification comment.", [pd.address, i, object.get(stmt, "Sid", ""), action])
}

deny contains msg if {
	some pd in policy_docs
	some i, stmt in statements_of(pd.doc)
	stmt.Effect == "Allow"
	object.get(stmt, "Sid", "") != "OxideAllowWildcardAction"
	some resource in resources_of(stmt)
	resource == "*"
	msg := sprintf("%s statement[%d] (Sid=%q) allows wildcard Resource \"*\". Scope to specific ARNs or set Sid=\"OxideAllowWildcardAction\".", [pd.address, i, object.get(stmt, "Sid", "")])
}

deny contains msg if {
	some pd in policy_docs
	some i, stmt in statements_of(pd.doc)
	stmt.Effect == "Allow"
	object.get(stmt, "Sid", "") != "OxideAllowMissingCondition"
	not stmt.Condition
	msg := sprintf("%s statement[%d] (Sid=%q) has no Condition block. Add one (e.g. aws:SourceArn, aws:PrincipalAccount) or set Sid=\"OxideAllowMissingCondition\".", [pd.address, i, object.get(stmt, "Sid", "")])
}
